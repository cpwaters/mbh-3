import { describe, expect, it } from 'vitest';
import { AppError, MAX_OUTBOX_ATTEMPTS, type Tenant } from '@mbh/domain';
import {
  InMemoryGeocoder,
  InMemoryMailer,
  InMemoryObjectStorage,
  InMemoryRouteProvider,
  InMemorySubscriptionManager,
} from '@mbh/provider-mocks';
import { runDrainOnce, type DrainDeps } from './drain.js';
import { dispatch } from './pipeline.js';
import { buildRegistry } from './registry.js';
import { makeHarness, type Harness } from './test-harness.js';

// Cancel subscription on the Billing page: the owner asks, the drain tells
// Stripe to stop at the end of the paid period, and the company shows it.

const PERIOD_END = '2026-12-31T00:00:00.000Z';
let request = 0;
let ids = 0;

async function subscribed(over: Record<string, unknown> = {}): Promise<Harness> {
  const h = await makeHarness();
  await h.store.runBatch([
    {
      kind: 'update',
      path: 'tenants/shipper-1',
      data: {
        billing: {
          stripeCustomerId: 'cus_1',
          stripeSubscriptionId: 'sub_1',
          tier: 'growth',
          status: 'active',
          currentPeriodEnd: PERIOD_END,
          cancelAtPeriodEnd: false,
          override: null,
          ...over,
        },
      },
    },
  ]);
  return h;
}

const change = (h: Harness, cancel: boolean, actor = 'ship-owner') =>
  h.run(actor, { type: 'changeSubscription', payload: { tenantId: 'shipper-1', cancel }, requestId: `r-${++request}` });

function drainDeps(h: Harness, subscriptions: InMemorySubscriptionManager | null): DrainDeps {
  return {
    store: h.store,
    geocoder: new InMemoryGeocoder(),
    routeProvider: new InMemoryRouteProvider(),
    mailer: new InMemoryMailer(),
    objectStorage: new InMemoryObjectStorage(),
    planCatalog: null,
    vehicleRegistry: null,
    fuelPrices: null,
    subscriptions,
    accounts: null,
    now: () => '2026-12-04T12:00:00.000Z',
    newId: (prefix: string) => `${prefix}-drain-${++ids}`,
  };
}

const stripe = () =>
  new InMemorySubscriptionManager().set('sub_1', { status: 'active', cancelAtPeriodEnd: false, currentPeriodEnd: PERIOD_END });

const billingOf = async (h: Harness) => ((await h.store.getDoc('tenants/shipper-1')) as unknown as Tenant).billing;

async function expectAppError(promise: Promise<unknown>, code: string): Promise<AppError> {
  const err = await promise.then(
    () => null,
    (e: unknown) => e
  );
  expect(err).toBeInstanceOf(AppError);
  expect((err as AppError).code).toBe(code);
  return err as AppError;
}

describe('cancelling a subscription', () => {
  it('asks Stripe to stop at the end of the paid period, and shows it on the company', async () => {
    const h = await subscribed();
    const subs = stripe();
    await change(h, true);
    expect(await billingOf(h)).toMatchObject({ cancelAtPeriodEnd: false, change: { cancel: true } });

    const summary = await runDrainOnce(drainDeps(h, subs));
    expect(summary.changed).toBe(1);
    expect(subs.calls).toEqual(['cancel:sub_1']);
    const billing = await billingOf(h);
    expect(billing).toMatchObject({ cancelAtPeriodEnd: true, currentPeriodEnd: PERIOD_END, status: 'active', tier: 'growth' });
    expect(billing?.change).toBeUndefined();
    const audit = await h.store.query({ collection: 'audit', filters: [{ field: 'action', op: '==', value: 'changeSubscription' }] });
    expect(audit.map((a) => a.data)).toEqual(
      expect.arrayContaining([expect.objectContaining({ source: 'system', tenantId: 'shipper-1', cancel: true })])
    );
  });

  it('can be taken back before the period ends', async () => {
    const h = await subscribed({ cancelAtPeriodEnd: true });
    const subs = new InMemorySubscriptionManager().set('sub_1', { status: 'active', cancelAtPeriodEnd: true, currentPeriodEnd: PERIOD_END });
    await change(h, false);
    await runDrainOnce(drainDeps(h, subs));
    expect(subs.calls).toEqual(['keep:sub_1']);
    expect(await billingOf(h)).toMatchObject({ cancelAtPeriodEnd: false });
  });

  it('is the owner’s alone, and works for a suspended company', async () => {
    const h = await subscribed();
    await expectAppError(change(h, true, 'ship-dispatch'), 'forbidden');
    await expectAppError(change(h, true, 'car-owner'), 'forbidden');
    await h.store.runBatch([{ kind: 'update', path: 'tenants/shipper-1', data: { status: 'suspended', suspendedReason: 'Unpaid' } }]);
    await change(h, true);
  });

  it('says so when there is nothing to cancel, it is already cancelled, or a request is on its way', async () => {
    const none = await makeHarness();
    await expectAppError(change(none, true), 'conflict');
    const ended = await subscribed({ status: 'canceled' });
    await expectAppError(change(ended, true), 'conflict');
    const already = await subscribed({ cancelAtPeriodEnd: true });
    expect((await expectAppError(change(already, true), 'conflict')).message).toMatch(/already cancelled/);
    const h = await subscribed();
    await change(h, true);
    expect((await expectAppError(change(h, true), 'conflict')).message).toMatch(/on its way/);
  });

  it('retries a Stripe outage, then gives up and says why on the company', async () => {
    const h = await subscribed();
    const subs = stripe();
    await change(h, true);
    for (let i = 0; i < MAX_OUTBOX_ATTEMPTS; i++) subs.failOnce('Stripe is down');
    for (let i = 0; i < MAX_OUTBOX_ATTEMPTS; i++) await runDrainOnce(drainDeps(h, subs));
    expect(await billingOf(h)).toMatchObject({ cancelAtPeriodEnd: false, change: { cancel: true, error: 'Stripe is down' } });
    // And the owner may ask again straight away.
    await change(h, true);
  });

  it('says plainly when the server has no Stripe key', async () => {
    const h = await subscribed();
    await change(h, true);
    await runDrainOnce(drainDeps(h, null));
    expect((await billingOf(h))?.change?.error).toMatch(/no Stripe key/);
  });
});

describe('the webhook while a cancel is on its way', () => {
  it('keeps the request shown until Stripe reports the state it asked for', async () => {
    const h = await subscribed();
    await change(h, true);
    const registry = buildRegistry();
    let n = 0;
    const newId = (prefix: string) => `${prefix}-stripe-${++n}`;
    // As the verified webhook delivers them: a system action.
    const asStripe = (request: { type: string; payload: unknown; requestId: string }) =>
      dispatch({ store: h.store, now: '2026-12-04T12:10:00.000Z', newId, source: 'system' }, registry, { actorId: 'system:billing', email: null }, request);
    const event = (cancelAtPeriodEnd: boolean, n: number) =>
      asStripe(
        {
          type: 'recordBillingEvent',
          payload: {
            kind: 'subscriptionChanged',
            eventId: `evt_${n}`,
            createdAt: `2026-12-04T12:0${n}:00.000Z`,
            customerId: 'cus_1',
            subscriptionId: 'sub_1',
            status: 'active',
            tier: 'growth',
            currentPeriodEnd: PERIOD_END,
            cancelAtPeriodEnd,
          },
          requestId: `evt_${n}`,
        }
      );
    // The customer record ties cus_1 to the company first.
    await asStripe(
      {
        type: 'recordBillingEvent',
        payload: { kind: 'checkoutCompleted', eventId: 'evt_0', createdAt: '2026-12-01T00:00:00.000Z', customerId: 'cus_1', subscriptionId: 'sub_1', tenantId: 'shipper-1' },
        requestId: 'evt_0',
      }
    );
    await event(false, 1);
    expect((await billingOf(h))?.change).toMatchObject({ cancel: true });
    await event(true, 2);
    expect((await billingOf(h))?.change).toBeUndefined();
  });
});
