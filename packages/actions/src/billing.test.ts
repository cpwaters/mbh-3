import { describe, expect, it } from 'vitest';
import { AppError, FOUNDER_EMAIL, type BillingEvent } from '@mbh/domain';
import { InMemoryDataStore, MockAuthProvider, MockBillingWebhook, MOCK_WEBHOOK_SIGNATURE } from '@mbh/provider-mocks';
import { buildRegistry } from './registry.js';
import { BILLING_WEBHOOK_PATH, handleHttpRequest, type HttpDispatchDeps } from './http-dispatch.js';
import { makeHarness, makeIdGen, validPostLoadPayload, type Harness } from './test-harness.js';

const NOW = '2026-10-27T12:00:00.000Z';
const founder = { actorId: 'founder-1', email: FOUNDER_EMAIL };

async function expectAppError(promise: Promise<unknown>, code: string): Promise<AppError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).code).toBe(code);
    return err as AppError;
  }
  throw new Error(`expected an AppError with code ${code}, but the call resolved`);
}

const checkout = (overrides: Partial<Extract<BillingEvent, { kind: 'checkoutCompleted' }>> = {}): BillingEvent => ({
  kind: 'checkoutCompleted',
  eventId: 'evt_checkout',
  createdAt: '2026-10-27T11:00:00.000Z',
  customerId: 'cus_1',
  subscriptionId: 'sub_1',
  tenantId: 'shipper-1',
  ...overrides,
});

const subscription = (
  overrides: Partial<Extract<BillingEvent, { kind: 'subscriptionChanged' }>> = {}
): BillingEvent => ({
  kind: 'subscriptionChanged',
  eventId: 'evt_sub',
  createdAt: '2026-10-27T11:00:01.000Z',
  customerId: 'cus_1',
  subscriptionId: 'sub_1',
  status: 'active',
  tier: 'growth',
  currentPeriodEnd: '2026-11-27T11:00:00.000Z',
  cancelAtPeriodEnd: false,
  ...overrides,
});

async function makeApi(withWebhook = true) {
  const store = new InMemoryDataStore();
  const auth = new MockAuthProvider();
  auth.grant('owner-token', 'ship-owner');
  auth.grant('founder-token', 'founder-1', FOUNDER_EMAIL);
  await store.runBatch([
    { kind: 'create', path: 'tenants/shipper-1', data: { tenantId: 'shipper-1', name: 'Acme', capabilities: ['shipper'] } },
    {
      kind: 'create',
      path: 'tenants/shipper-1/members/ship-owner',
      data: { tenantId: 'shipper-1', actorId: 'ship-owner', role: 'owner', status: 'active', displayName: 'Owner' },
    },
  ]);
  const deps: HttpDispatchDeps = {
    store,
    auth,
    registry: buildRegistry(),
    now: () => NOW,
    newId: makeIdGen(),
    billingWebhook: withWebhook ? new MockBillingWebhook() : null,
  };
  // null = send no signature header at all.
  const webhook = (body: unknown, signature: string | null = MOCK_WEBHOOK_SIGNATURE) =>
    handleHttpRequest(deps, {
      method: 'POST',
      path: BILLING_WEBHOOK_PATH,
      body: null,
      rawBody: JSON.stringify(body),
      ...(signature !== null ? { webhookSignature: signature } : {}),
    });
  return { store, deps, webhook };
}

describe('the billing webhook route', () => {
  it('fails closed before a signing secret exists — nothing is recorded', async () => {
    const { store, webhook } = await makeApi(false);
    const res = await webhook(checkout());
    expect(res.status).toBe(503);
    expect(await store.getDoc('billingCustomers/cus_1')).toBeNull();
  });

  it('refuses an unsigned or wrongly signed body', async () => {
    const { store, webhook } = await makeApi();
    expect((await webhook(checkout(), null)).status).toBe(400);
    expect((await webhook(checkout(), 'forged')).status).toBe(400);
    expect(await store.getDoc('billingCustomers/cus_1')).toBeNull();
  });

  it('acknowledges an event it does not act on with a 2xx, so the provider stops retrying', async () => {
    const { webhook } = await makeApi();
    expect(await webhook({ ignore: 'invoice.paid' })).toMatchObject({ status: 200, body: { ok: true, ignored: 'invoice.paid' } });
  });

  it('records checkout then subscription onto the company, as a system action', async () => {
    const { store, webhook } = await makeApi();
    expect((await webhook(checkout())).status).toBe(200);
    expect((await webhook(subscription())).status).toBe(200);

    const tenant = (await store.getDoc('tenants/shipper-1')) as { billing: Record<string, unknown> };
    expect(tenant.billing).toMatchObject({
      stripeCustomerId: 'cus_1',
      stripeSubscriptionId: 'sub_1',
      tier: 'growth',
      status: 'active',
      currentPeriodEnd: '2026-11-27T11:00:00.000Z',
      cancelAtPeriodEnd: false,
      override: null,
    });
    const audit = await store.query({ collection: 'audit', filters: [{ field: 'action', op: '==', value: 'recordBillingEvent' }] });
    expect(audit.map((a) => a.data)).toEqual(
      expect.arrayContaining([expect.objectContaining({ actorId: 'system:billing', source: 'system', stripeEventId: 'evt_sub' })])
    );
  });

  it('gets the same answer when the subscription arrives before the checkout', async () => {
    const { store, webhook } = await makeApi();
    await webhook(subscription());
    // Plan known, company not yet: nothing projected onto any tenant.
    expect(await store.getDoc('tenants/shipper-1')).not.toHaveProperty('billing');
    await webhook(checkout());
    expect(await store.getDoc('tenants/shipper-1')).toMatchObject({ billing: { tier: 'growth', status: 'active' } });
  });

  it('applies a redelivered event once, answering the replay from the marker', async () => {
    const { store, webhook } = await makeApi();
    await webhook(checkout());
    const first = await webhook(subscription());
    const replay = await webhook(subscription());
    expect(replay).toEqual(first);
    const audit = await store.query({ collection: 'audit', filters: [{ field: 'stripeEventId', op: '==', value: 'evt_sub' }] });
    expect(audit).toHaveLength(1);
  });

  it('does not let a late, older event roll the plan back', async () => {
    const { store, webhook } = await makeApi();
    await webhook(checkout());
    await webhook(subscription({ eventId: 'evt_new', createdAt: '2026-10-27T11:05:00.000Z', status: 'canceled' }));
    const res = await webhook(subscription({ eventId: 'evt_old', createdAt: '2026-10-27T11:01:00.000Z', status: 'active' }));
    expect(res.body).toMatchObject({ ok: true, result: { applied: false } });
    expect(await store.getDoc('tenants/shipper-1')).toMatchObject({ billing: { status: 'canceled' } });
  });

  it('records a customer whose reference names no company, but ties it to nothing', async () => {
    const { store, webhook } = await makeApi();
    const res = await webhook(checkout({ tenantId: 'no-such-company' }));
    expect(res.status).toBe(200);
    expect(await store.getDoc('billingCustomers/cus_1')).not.toHaveProperty('tenantId');
  });

  it('keeps the founder’s override when Stripe reports a change', async () => {
    const { store, webhook } = await makeApi();
    await store.runBatch([
      {
        kind: 'update',
        path: 'tenants/shipper-1',
        data: { billing: { override: { tier: 'fleet', note: 'Pilot', setAt: NOW } } },
      },
    ]);
    await webhook(checkout());
    await webhook(subscription({ status: 'canceled' }));
    expect(await store.getDoc('tenants/shipper-1')).toMatchObject({
      billing: { status: 'canceled', override: { tier: 'fleet' } },
    });
  });
});

describe('a subscription to a price with no plan tag', () => {
  it('gets the plan the app knows that price as, from the founder’s links', async () => {
    const { store, webhook } = await makeApi();
    await store.runBatch([{ kind: 'create', path: 'platformConfig/pricePlans', data: { price_hand: 'driver_pro' } }]);
    await webhook(checkout());
    await webhook(subscription({ tier: null, priceId: 'price_hand' }));
    expect(await store.getDoc('tenants/shipper-1')).toMatchObject({ billing: { tier: 'driver_pro', status: 'active' } });
  });

  it('gets no plan when the app has never known the price either', async () => {
    const { store, webhook } = await makeApi();
    await webhook(checkout());
    await webhook(subscription({ tier: null, priceId: 'price_unknown' }));
    expect((await store.getDoc('tenants/shipper-1'))?.billing).toMatchObject({ tier: null });
  });
});

describe('recordBillingEvent is the system’s alone', () => {
  it('refuses it through POST /api/dispatch — even from the founder', async () => {
    const { deps, store } = await makeApi();
    for (const token of ['owner-token', 'founder-token']) {
      const res = await handleHttpRequest(deps, {
        method: 'POST',
        path: '/api/dispatch',
        authorization: `Bearer ${token}`,
        body: { type: 'recordBillingEvent', payload: checkout(), requestId: `r-${token}` },
      });
      expect(res.status).toBe(403);
    }
    expect(await store.getDoc('billingCustomers/cus_1')).toBeNull();
  });
});

async function enforce(h: Harness, links: Record<string, string> = { starter: 'https://buy.stripe.com/starter' }) {
  await h.run(founder, {
    type: 'setBillingConfig',
    payload: {
      enforced: true,
      paymentLinks: { starter: '', growth: '', fleet: '', ...links },
      portalUrl: '',
      monthlyPricePence: {},
    },
    requestId: `r-config-${Math.random()}`,
  });
}

const post = (h: Harness, requestId: string, actor = 'ship-owner') =>
  h.run(actor, { type: 'postLoad', payload: validPostLoadPayload(), requestId });

describe('the load allowance', () => {
  it('does not bite until the founder switches enforcement on', async () => {
    const h = await makeHarness();
    for (let i = 0; i < 5; i += 1) await post(h, `r-${i}`);
  });

  it('lets a free shipper post one load a month, and says how to get more', async () => {
    const h = await makeHarness();
    await enforce(h);
    await post(h, 'r-1');
    const err = await expectAppError(post(h, 'r-2'), 'forbidden');
    expect(err.message).toMatch(/1 load a month.*shipper plan under Billing/);
  });

  it('starts a new day at UK midnight: yesterday’s post does not count', async () => {
    const h = await makeHarness();
    await enforce(h);
    // FIXED_NOW is 09:00 UTC on 1 August — 10:00 BST; the UK day began at
    // 23:00 UTC on 31 July. A load posted at 22:30 UTC was yesterday.
    await h.store.runBatch([
      {
        kind: 'create',
        path: 'loads/load-yesterday',
        data: { loadId: 'load-yesterday', tenantId: 'shipper-1', status: 'available', createdAt: '2026-07-31T22:30:00.000Z' },
      },
    ]);
    await expect(post(h, 'r-1')).resolves.toBeTruthy();
  });

  it('counts a cancelled load, so post-and-cancel is not a way round it', async () => {
    const h = await makeHarness();
    await enforce(h);
    const { loadId } = (await post(h, 'r-1')) as { loadId: string };
    await h.run('ship-owner', {
      type: 'cancelLoad',
      payload: { shipperTenantId: 'shipper-1', loadId },
      requestId: 'r-cancel',
    });
    await expectAppError(post(h, 'r-2'), 'forbidden');
  });

  it('lets a plan the founder gave carry on past the free allowance', async () => {
    const h = await makeHarness();
    await enforce(h);
    await h.run(founder, {
      type: 'setCompanyPlan',
      payload: { tenantId: 'shipper-1', tier: 'fleet', note: 'Pilot customer' },
      requestId: 'r-plan',
    });
    for (let i = 0; i < 6; i += 1) await post(h, `r-${i}`);
    expect(await h.store.getDoc('tenants/shipper-1')).toMatchObject({
      billing: { override: { tier: 'fleet', note: 'Pilot customer' } },
    });
  });
});

describe('setBillingConfig', () => {
  it('is the founder’s alone', async () => {
    const h = await makeHarness();
    await expectAppError(
      h.run('ship-owner', {
        type: 'setBillingConfig',
        payload: { enforced: false, paymentLinks: { starter: '', growth: '', fleet: '' }, portalUrl: '', monthlyPricePence: {} },
        requestId: 'r-1',
      }),
      'forbidden'
    );
  });

  it('will not enforce plans while there is nowhere to pay', async () => {
    const h = await makeHarness();
    const err = await expectAppError(enforce(h, {}), 'invalid-payload');
    expect(err.message).toMatch(/payment link/);
  });

  it('refuses a link that is not Stripe’s, so a typo cannot send shippers elsewhere', async () => {
    const h = await makeHarness();
    await expectAppError(enforce(h, { starter: 'https://buy.stripe.com.evil.test/x' }), 'invalid-payload');
  });

  it('stores only the links that were given', async () => {
    const h = await makeHarness();
    await enforce(h, { growth: 'https://buy.stripe.com/growth' });
    expect(await h.store.getDoc('platformConfig/billing')).toMatchObject({
      enforced: true,
      paymentLinks: { growth: 'https://buy.stripe.com/growth' },
    });
  });
});

describe('setCompanyPlan', () => {
  it('is the founder’s alone', async () => {
    const h = await makeHarness();
    await expectAppError(
      h.run('ship-owner', { type: 'setCompanyPlan', payload: { tenantId: 'shipper-1', tier: 'fleet' }, requestId: 'r-1' }),
      'forbidden'
    );
  });

  it('refuses a shipper plan for a carrier-only company', async () => {
    const h = await makeHarness();
    await expectAppError(
      h.run(founder, { type: 'setCompanyPlan', payload: { tenantId: 'carrier-1', tier: 'fleet' }, requestId: 'r-1' }),
      'conflict'
    );
  });

  it('removes an override, returning the company to what it pays for', async () => {
    const h = await makeHarness();
    await h.run(founder, { type: 'setCompanyPlan', payload: { tenantId: 'shipper-1', tier: 'growth' }, requestId: 'r-1' });
    await h.run(founder, { type: 'setCompanyPlan', payload: { tenantId: 'shipper-1', tier: null }, requestId: 'r-2' });
    expect(await h.store.getDoc('tenants/shipper-1')).toMatchObject({ billing: { override: null } });
  });
});

describe('the 30-day free trial', () => {
  it('starts when a company is created', async () => {
    const h = await makeHarness();
    const { tenantId } = (await h.run('newcomer', {
      type: 'createTenant',
      payload: { name: 'New Haulage', capabilities: ['carrier'] },
      requestId: 'r-create',
    })) as { tenantId: string };
    // FIXED_NOW is 2026-08-01T09:00Z.
    expect(await h.store.getDoc(`tenants/${tenantId}`)).toMatchObject({ trialEndsAt: '2026-08-31T09:00:00.000Z' });
  });

  it('lets a shipper in its trial post past the free allowance', async () => {
    const h = await makeHarness();
    await enforce(h);
    await h.store.runBatch([
      { kind: 'update', path: 'tenants/shipper-1', data: { trialEndsAt: '2026-08-10T00:00:00.000Z' } },
    ]);
    for (let i = 0; i < 5; i += 1) await post(h, `r-${i}`);
  });
});

describe('accepting loads after the trial', () => {
  async function postedLoad(h: Harness): Promise<string> {
    return ((await post(h, 'r-post')) as { loadId: string }).loadId;
  }
  const accept = (h: Harness, loadId: string) =>
    h.run('driver-1', { type: 'acceptLoad', payload: { carrierTenantId: 'carrier-1', loadId }, requestId: 'r-accept' });

  it('is open to anyone while plans are not enforced', async () => {
    const h = await makeHarness();
    await expect(accept(h, await postedLoad(h))).resolves.toBeTruthy();
  });

  it('allows one pick-up a month once the trial has ended with no plan, and says how to get more', async () => {
    const h = await makeHarness();
    const first = ((await post(h, 'r-post-1')) as { loadId: string }).loadId;
    const second = ((await post(h, 'r-post-2')) as { loadId: string }).loadId;
    await enforce(h);
    await h.store.runBatch([
      { kind: 'update', path: 'tenants/carrier-1', data: { trialEndsAt: '2026-07-31T00:00:00.000Z' } },
    ]);
    // The limit is the company's, so a second driver at the same carrier is
    // refused too — otherwise adding drivers would be a way round it.
    await expect(
      h.run('driver-1', { type: 'acceptLoad', payload: { carrierTenantId: 'carrier-1', loadId: first }, requestId: 'r-a1' })
    ).resolves.toBeTruthy();
    const err = await expectAppError(
      h.run('driver-2', { type: 'acceptLoad', payload: { carrierTenantId: 'carrier-1', loadId: second }, requestId: 'r-a2' }),
      'forbidden'
    );
    expect(err.message).toMatch(/1 load a month.*Driver plan/);
  });

  it('does not count a pick-up from yesterday', async () => {
    const h = await makeHarness();
    const loadId = await postedLoad(h);
    await enforce(h);
    await h.store.runBatch([
      { kind: 'update', path: 'tenants/carrier-1', data: { trialEndsAt: '2026-07-31T00:00:00.000Z' } },
      {
        kind: 'create',
        path: 'jobs/job-yesterday',
        data: { jobId: 'job-yesterday', carrierTenantId: 'carrier-1', driverActorId: 'driver-2', status: 'delivered', createdAt: '2026-07-31T22:30:00.000Z' },
      },
    ]);
    await expect(accept(h, loadId)).resolves.toBeTruthy();
  });

  it('is open in the trial, and on the Driver plan after it', async () => {
    const h = await makeHarness();
    const loadId = await postedLoad(h);
    await enforce(h);
    await h.store.runBatch([
      { kind: 'update', path: 'tenants/carrier-1', data: { trialEndsAt: '2026-08-10T00:00:00.000Z' } },
    ]);
    await expect(accept(h, loadId)).resolves.toBeTruthy();

    const h2 = await makeHarness();
    const loadId2 = await postedLoad(h2);
    await enforce(h2);
    await h2.store.runBatch([
      {
        kind: 'update',
        path: 'tenants/carrier-1',
        data: { billing: { tier: 'driver_new', status: 'active', override: null } },
      },
    ]);
    await expect(accept(h2, loadId2)).resolves.toBeTruthy();
  });

  it('never stops a job already accepted from being collected', async () => {
    const h = await makeHarness();
    const loadId = await postedLoad(h);
    const { jobId } = (await accept(h, loadId)) as { jobId: string };
    await enforce(h);
    await expect(
      h.run('driver-1', { type: 'collectJob', payload: { carrierTenantId: 'carrier-1', jobId }, requestId: 'r-collect' })
    ).resolves.toBeTruthy();
  });
});

describe('setCompanyPlan fits the plan to the company', () => {
  it('gives a carrier the Driver plan', async () => {
    const h = await makeHarness();
    await h.run(founder, { type: 'setCompanyPlan', payload: { tenantId: 'carrier-1', tier: 'driver_fleet' }, requestId: 'r-1' });
    expect(await h.store.getDoc('tenants/carrier-1')).toMatchObject({ billing: { override: { tier: 'driver_fleet' } } });
  });

  it('refuses a shipper plan for a carrier-only company, and the Driver plan for a shipper-only one', async () => {
    const h = await makeHarness();
    await expectAppError(
      h.run(founder, { type: 'setCompanyPlan', payload: { tenantId: 'carrier-1', tier: 'fleet' }, requestId: 'r-1' }),
      'conflict'
    );
    await expectAppError(
      h.run(founder, { type: 'setCompanyPlan', payload: { tenantId: 'shipper-1', tier: 'driver_new' }, requestId: 'r-2' }),
      'conflict'
    );
  });
});

describe('a free plan for a number of days', () => {
  it('ends after the days given, and records when', async () => {
    const h = await makeHarness();
    await h.run(founder, {
      type: 'setCompanyPlan',
      payload: { tenantId: 'carrier-1', tier: 'driver_new', note: 'Trial extension', days: 7 },
      requestId: 'r-1',
    });
    // FIXED_NOW is 2026-08-01T09:00Z.
    expect(await h.store.getDoc('tenants/carrier-1')).toMatchObject({
      billing: { override: { tier: 'driver_new', expiresAt: '2026-08-08T09:00:00.000Z' } },
    });
  });

  it('has no end date when none is chosen', async () => {
    const h = await makeHarness();
    await h.run(founder, {
      type: 'setCompanyPlan',
      payload: { tenantId: 'carrier-1', tier: 'driver_new', days: null },
      requestId: 'r-1',
    });
    expect(await h.store.getDoc('tenants/carrier-1')).toMatchObject({ billing: { override: { expiresAt: null } } });
  });

  it('refuses a length that is not offered', async () => {
    const h = await makeHarness();
    await expectAppError(
      h.run(founder, {
        type: 'setCompanyPlan',
        payload: { tenantId: 'carrier-1', tier: 'driver_new', days: 365 },
        requestId: 'r-1',
      }),
      'invalid-payload'
    );
  });
});

describe('the Driver plans meter pick-ups by the month', () => {
  // Driver New allows 20 a month; seed 20 accepted this month (and one
  // last month, which must not count) and the 21st is refused.
  async function carrierWithPickups(tier: 'driver_new' | 'driver_fleet' | 'driver_pro', thisMonth: number) {
    const h = await makeHarness();
    const { loadId } = (await post(h, 'r-post')) as { loadId: string };
    await enforce(h);
    const jobs = Array.from({ length: thisMonth }, (_, i) => ({
      kind: 'create' as const,
      path: `jobs/job-month-${i}`,
      data: { jobId: `job-month-${i}`, carrierTenantId: 'carrier-1', driverActorId: 'driver-2', status: 'closed', createdAt: '2026-08-01T01:00:00.000Z' },
    }));
    await h.store.runBatch([
      { kind: 'update', path: 'tenants/carrier-1', data: { billing: { tier, status: 'active', override: null } } },
      {
        kind: 'create',
        path: 'jobs/job-last-month',
        data: { jobId: 'job-last-month', carrierTenantId: 'carrier-1', driverActorId: 'driver-2', status: 'closed', createdAt: '2026-07-31T12:00:00.000Z' },
      },
      ...jobs,
    ]);
    const accept = () =>
      h.run('driver-1', { type: 'acceptLoad', payload: { carrierTenantId: 'carrier-1', loadId }, requestId: 'r-accept' });
    return { accept };
  }

  it('lets Driver New pick up its 20th load of the month', async () => {
    const { accept } = await carrierWithPickups('driver_new', 19);
    await expect(accept()).resolves.toBeTruthy();
  });

  it('refuses Driver New a 21st, pointing it at Driver Fleet', async () => {
    const { accept } = await carrierWithPickups('driver_new', 20);
    const err = await expectAppError(accept(), 'forbidden');
    expect(err.message).toMatch(/Driver New.*Driver Fleet/);
  });

  it('never stops Driver Pro', async () => {
    await expect((await carrierWithPickups('driver_pro', 200)).accept()).resolves.toBeTruthy();
  });

  it('gives Driver Fleet room for more, but not without limit', async () => {
    await expect((await carrierWithPickups('driver_fleet', 20)).accept()).resolves.toBeTruthy();
    await expectAppError((await carrierWithPickups('driver_fleet', 60)).accept(), 'forbidden');
  });
});

async function dual(h: Harness, data: Record<string, unknown> = {}): Promise<void> {
  await h.store.runBatch([
    { kind: 'update', path: 'tenants/carrier-1', data: { capabilities: ['shipper', 'carrier'], ...data } },
  ]);
}

async function dualOperator(h: Harness, enabled: boolean): Promise<void> {
  await h.run(founder, {
    type: 'setFeatureFlag',
    payload: { feature: 'dualOperator', enabled },
    requestId: `r-flag-${String(enabled)}`,
  });
}

describe('a company that both ships and carries, with Dual Operator accounts switched on', () => {

  it('can only be given the Dual Operator Unlimited plan', async () => {
    const h = await makeHarness();
    await dualOperator(h, true);
    await dual(h);
    for (const [i, tier] of (['fleet', 'driver_pro', 'starter'] as const).entries()) {
      const err = await expectAppError(
        h.run(founder, { type: 'setCompanyPlan', payload: { tenantId: 'carrier-1', tier }, requestId: `r-no-${i}` }),
        'conflict'
      );
      expect(err.message).toMatch(/both ships and carries, so its plan is Dual Operator Unlimited/);
    }
    await h.run(founder, {
      type: 'setCompanyPlan',
      payload: { tenantId: 'carrier-1', tier: 'dual_operator' },
      requestId: 'r-yes',
    });
    expect(await h.store.getDoc('tenants/carrier-1')).toMatchObject({
      billing: { override: { tier: 'dual_operator' } },
    });
  });

  it('is not a plan for a company on one side only', async () => {
    const h = await makeHarness();
    await dualOperator(h, true);
    await expectAppError(
      h.run(founder, {
        type: 'setCompanyPlan',
        payload: { tenantId: 'shipper-1', tier: 'dual_operator' },
        requestId: 'r-ship',
      }),
      'conflict'
    );
    await expectAppError(
      h.run(founder, {
        type: 'setCompanyPlan',
        payload: { tenantId: 'carrier-1', tier: 'dual_operator' },
        requestId: 'r-carry',
      }),
      'conflict'
    );
  });

  it('without a plan after the trial, is pointed at the combined plan', async () => {
    const h = await makeHarness();
    await dualOperator(h, true);
    const first = ((await post(h, 'r-p1')) as { loadId: string }).loadId;
    const second = ((await post(h, 'r-p2')) as { loadId: string }).loadId;
    await enforce(h);
    await dual(h, { trialEndsAt: '2026-07-31T00:00:00.000Z' });
    await h.run('driver-1', {
      type: 'acceptLoad',
      payload: { carrierTenantId: 'carrier-1', loadId: first },
      requestId: 'r-a1',
    });
    const err = await expectAppError(
      h.run('driver-2', {
        type: 'acceptLoad',
        payload: { carrierTenantId: 'carrier-1', loadId: second },
        requestId: 'r-a2',
      }),
      'forbidden'
    );
    expect(err.message).toMatch(/1 load a month.*Dual Operator Unlimited plan/);
  });

  it('on the combined plan, picks up without limit', async () => {
    const h = await makeHarness();
    await dualOperator(h, true);
    const loads: string[] = [];
    for (let i = 0; i < 3; i += 1) loads.push(((await post(h, `r-p${i}`)) as { loadId: string }).loadId);
    await enforce(h);
    await dual(h, {
      trialEndsAt: '2026-07-31T00:00:00.000Z',
      billing: { tier: 'dual_operator', status: 'active', override: null },
    });
    // Three drivers' worth in a day — well past the free allowance.
    for (const [i, loadId] of loads.entries()) {
      await h.run(i === 0 ? 'driver-1' : i === 1 ? 'driver-2' : 'car-owner', {
        type: 'acceptLoad',
        payload: { carrierTenantId: 'carrier-1', loadId },
        requestId: `r-acc-${i}`,
      });
    }
  });
});

describe('a company that both ships and carries, with Dual Operator accounts switched off (the default)', () => {
  it('can be given a shipper or Driver plan as before, but not the combined one', async () => {
    const h = await makeHarness();
    await dual(h);
    await h.run(founder, { type: 'setCompanyPlan', payload: { tenantId: 'carrier-1', tier: 'fleet' }, requestId: 'r-f' });
    await h.run(founder, {
      type: 'setCompanyPlan',
      payload: { tenantId: 'carrier-1', tier: 'driver_pro' },
      requestId: 'r-dp',
    });
    const err = await expectAppError(
      h.run(founder, {
        type: 'setCompanyPlan',
        payload: { tenantId: 'carrier-1', tier: 'dual_operator' },
        requestId: 'r-sc',
      }),
      'conflict'
    );
    expect(err.message).toMatch(/switched off.*Features/);
  });

  it('without a plan, is pointed at a Driver plan, as before', async () => {
    const h = await makeHarness();
    const first = ((await post(h, 'r-p1')) as { loadId: string }).loadId;
    const second = ((await post(h, 'r-p2')) as { loadId: string }).loadId;
    await enforce(h);
    await dual(h, { trialEndsAt: '2026-07-31T00:00:00.000Z' });
    await h.run('driver-1', {
      type: 'acceptLoad',
      payload: { carrierTenantId: 'carrier-1', loadId: first },
      requestId: 'r-a1',
    });
    const err = await expectAppError(
      h.run('driver-2', {
        type: 'acceptLoad',
        payload: { carrierTenantId: 'carrier-1', loadId: second },
        requestId: 'r-a2',
      }),
      'forbidden'
    );
    expect(err.message).toMatch(/Driver plan/);
    expect(err.message).not.toMatch(/Dual Operator/);
  });
});

