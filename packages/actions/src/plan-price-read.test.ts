import { describe, expect, it } from 'vitest';
import { AppError, FOUNDER_EMAIL, MAX_OUTBOX_ATTEMPTS, type LinkedPrice } from '@mbh/domain';
import {
  InMemoryGeocoder,
  InMemoryMailer,
  InMemoryObjectStorage,
  InMemoryPlanCatalog,
  InMemoryRouteProvider,
} from '@mbh/provider-mocks';
import { runDrainOnce, type DrainDeps } from './drain.js';
import { makeHarness, type Harness } from './test-harness.js';

// Prices are set in Stripe only. The founder pastes each plan's payment link;
// the drain reads what the link sells and records it as the plan's price.

const founder = { actorId: 'founder-1', email: FOUNDER_EMAIL };
const GROWTH_LINK = 'https://buy.stripe.com/growth';
const STARTER_LINK = 'https://buy.stripe.com/starter';
let request = 0;

const growthPrice = (extra: Partial<LinkedPrice> = {}): LinkedPrice => ({
  priceId: 'price_growth',
  pence: 12_900,
  currency: 'gbp',
  interval: 'month',
  intervalCount: 1,
  tier: 'growth',
  linkActive: true,
  ...extra,
});

const saveLinks = (h: Harness, links: Record<string, string>, actor: string | typeof founder = founder) =>
  h.run(actor, {
    type: 'setBillingConfig',
    payload: { enforced: false, paymentLinks: { starter: '', growth: '', fleet: '', ...links }, portalUrl: '' },
    requestId: `r-save-${++request}`,
  });

// One counter for every drain run, as real ids never repeat: a run's audit
// entries must not collide with an earlier run's.
let drainIds = 0;

function drainDeps(h: Harness, planCatalog: InMemoryPlanCatalog | null): DrainDeps {
  return {
    store: h.store,
    geocoder: new InMemoryGeocoder(),
    routeProvider: new InMemoryRouteProvider(),
    mailer: new InMemoryMailer(),
    objectStorage: new InMemoryObjectStorage(),
    planCatalog,
    vehicleRegistry: null,
    subscriptions: null,
    accounts: null,
    fuelPrices: null,
    now: () => '2026-12-01T12:00:00.000Z',
    newId: (prefix: string) => `${prefix}-drain-${++drainIds}`,
  };
}

async function expectAppError(promise: Promise<unknown>, code: string): Promise<AppError> {
  const err = await promise.then(
    () => null,
    (e: unknown) => e
  );
  expect(err).toBeInstanceOf(AppError);
  expect((err as AppError).code).toBe(code);
  return err as AppError;
}

describe('saving payment links', () => {
  it('queues a read of each new link’s price at Stripe, and never takes a price from the app', async () => {
    const h = await makeHarness();
    await saveLinks(h, { growth: GROWTH_LINK });

    expect(await h.store.getDoc('platformConfig/planPrices')).toEqual({
      growth: { link: GROWTH_LINK, status: 'checking', requestedAt: expect.any(String) },
    });
    const tasks = await h.store.query({ collection: 'outbox' });
    expect(tasks.map((t) => t.data)).toEqual([
      expect.objectContaining({ type: 'readPlanPrice', status: 'pending', tier: 'growth', link: GROWTH_LINK }),
    ]);
    // A price sent with the settings is ignored: prices come from Stripe.
    await h.run(founder, {
      type: 'setBillingConfig',
      payload: {
        enforced: false,
        paymentLinks: { starter: '', growth: GROWTH_LINK, fleet: '' },
        portalUrl: '',
        monthlyPricePence: { growth: 1 },
      },
      requestId: 'r-sneaky',
    });
    expect(await h.store.getDoc('platformConfig/billing')).toMatchObject({ monthlyPricePence: {} });
  });

  it('leaves an unchanged link’s price alone, and drops the price of a link taken away', async () => {
    const h = await makeHarness();
    const catalog = new InMemoryPlanCatalog().setLink(GROWTH_LINK, growthPrice());
    await saveLinks(h, { growth: GROWTH_LINK });
    await runDrainOnce(drainDeps(h, catalog));
    expect(await h.store.getDoc('platformConfig/billing')).toMatchObject({ monthlyPricePence: { growth: 12_900 } });

    await saveLinks(h, { growth: GROWTH_LINK }); // saved again, link unchanged
    expect(await h.store.getDoc('platformConfig/billing')).toMatchObject({ monthlyPricePence: { growth: 12_900 } });
    expect(await h.store.query({ collection: 'outbox', filters: [{ field: 'status', op: '==', value: 'pending' }] })).toHaveLength(0);

    await saveLinks(h, {}); // link removed
    expect(await h.store.getDoc('platformConfig/billing')).toMatchObject({ monthlyPricePence: {} });
    expect(await h.store.getDoc('platformConfig/planPrices')).toEqual({});
  });

  it('is the founder’s alone', async () => {
    const h = await makeHarness();
    await expectAppError(saveLinks(h, { growth: GROWTH_LINK }, 'ship-owner'), 'forbidden');
  });

  it('refuses a test-mode link or portal: MyBackHaul uses Stripe live mode only', async () => {
    const h = await makeHarness();
    const link = await expectAppError(saveLinks(h, { growth: 'https://buy.stripe.com/test_abc123' }), 'invalid-payload');
    expect(link.message).toMatch(/test-mode link.*live mode only/);
    const portal = await expectAppError(
      h.run(founder, {
        type: 'setBillingConfig',
        payload: {
          enforced: false,
          paymentLinks: { starter: '', growth: '', fleet: '' },
          portalUrl: 'https://billing.stripe.com/p/login/test_abc',
        },
        requestId: 'r-test-portal',
      }),
      'invalid-payload'
    );
    expect(portal.message).toMatch(/live mode only/);
    expect(await h.store.getDoc('platformConfig/billing')).toBeNull();
  });
});

describe('the drain reading a price', () => {
  it('records what the link sells as the plan’s price, for the back office and the Billing page', async () => {
    const h = await makeHarness();
    const catalog = new InMemoryPlanCatalog().setLink(GROWTH_LINK, growthPrice());
    await saveLinks(h, { growth: GROWTH_LINK });
    await runDrainOnce(drainDeps(h, catalog));

    expect(catalog.calls).toEqual([GROWTH_LINK, `terms:${GROWTH_LINK}`]);
    // Beside the pay button on Stripe's page: that it renews, and how to stop it.
    expect(catalog.terms.get(GROWTH_LINK)).toBe(
      'This subscription renews automatically at £129.00 every month until you cancel. ' +
        'Cancel at any time in MyBackHaul under Billing, Cancel subscription. ' +
        'Your plan then stays active until the end of the month you have paid for, and you will not be charged again.'
    );
    expect(await h.store.getDoc('platformConfig/billing')).toMatchObject({
      paymentLinks: { growth: GROWTH_LINK },
      monthlyPricePence: { growth: 12_900 },
    });
    expect(await h.store.getDoc('platformConfig/planPrices')).toMatchObject({
      growth: { link: GROWTH_LINK, status: 'done', pence: 12_900, priceId: 'price_growth' },
    });
    const audit = await h.store.query({ collection: 'audit', filters: [{ field: 'action', op: '==', value: 'readPlanPrice' }] });
    expect(audit).toHaveLength(1);
  });

  it('refuses a link that cannot be the plan’s, saying why, and shows no price for it', async () => {
    const cases: [Partial<LinkedPrice>, RegExp][] = [
      [{ interval: null }, /one-off payment/],
      [{ currency: 'eur' }, /EUR, not pounds/],
      [{ tier: 'fleet' }, /sells the Fleet price, not Growth/],
      [{ linkActive: false }, /switched off in Stripe/],
    ];
    for (const [extra, reason] of cases) {
      const h = await makeHarness();
      const catalog = new InMemoryPlanCatalog().setLink(GROWTH_LINK, growthPrice(extra));
      await saveLinks(h, { growth: GROWTH_LINK });
      await runDrainOnce(drainDeps(h, catalog));
      expect(await h.store.getDoc('platformConfig/planPrices')).toMatchObject({
        growth: { status: 'failed', lastError: expect.stringMatching(reason) },
      });
      expect((await h.store.getDoc('platformConfig/billing'))?.monthlyPricePence).toEqual({});
    }
  });

  it('says plainly when the server has no Stripe key, or Stripe has no such link', async () => {
    const noKey = await makeHarness();
    await saveLinks(noKey, { growth: GROWTH_LINK });
    await runDrainOnce(drainDeps(noKey, null));
    expect(await noKey.store.getDoc('platformConfig/planPrices')).toMatchObject({
      growth: { status: 'failed', lastError: expect.stringMatching(/no Stripe key/) },
    });

    const unknown = await makeHarness();
    await saveLinks(unknown, { growth: GROWTH_LINK });
    await runDrainOnce(drainDeps(unknown, new InMemoryPlanCatalog()));
    expect(await unknown.store.getDoc('platformConfig/planPrices')).toMatchObject({
      growth: { status: 'failed', lastError: expect.stringMatching(/no payment link/) },
    });
  });

  it('retries a Stripe outage, then gives up saying so', async () => {
    const h = await makeHarness();
    await saveLinks(h, { growth: GROWTH_LINK });
    for (let i = 0; i < MAX_OUTBOX_ATTEMPTS; i += 1) {
      await runDrainOnce(drainDeps(h, new InMemoryPlanCatalog().failOnce('Stripe is down')));
      const status = (await h.store.getDoc('platformConfig/planPrices'))?.growth as { status: string };
      expect(status.status).toBe(i < MAX_OUTBOX_ATTEMPTS - 1 ? 'checking' : 'failed');
    }
  });

  it('throws away an answer about a link that was swapped for another meanwhile', async () => {
    const h = await makeHarness();
    const catalog = new InMemoryPlanCatalog()
      .setLink(GROWTH_LINK, growthPrice())
      .setLink('https://buy.stripe.com/growth_2', growthPrice({ pence: 9_900, priceId: 'price_growth_2' }));
    await saveLinks(h, { growth: GROWTH_LINK });
    await saveLinks(h, { growth: 'https://buy.stripe.com/growth_2' });
    await runDrainOnce(drainDeps(h, catalog));
    expect(await h.store.getDoc('platformConfig/billing')).toMatchObject({ monthlyPricePence: { growth: 9_900 } });
    expect(await h.store.getDoc('platformConfig/planPrices')).toMatchObject({
      growth: { link: 'https://buy.stripe.com/growth_2', status: 'done', pence: 9_900 },
    });
  });

  it('closes a price change queued before prices moved to Stripe, without making it', async () => {
    const h = await makeHarness();
    await h.store.runBatch([
      {
        kind: 'create',
        path: 'outbox/task-old',
        data: { taskId: 'task-old', type: 'syncPlanPrice', status: 'pending', tenantId: 'platform', tier: 'growth', pence: 1, attempts: 0, createdAt: '2026-11-28T09:00:00.000Z' },
      },
    ]);
    const catalog = new InMemoryPlanCatalog();
    await runDrainOnce(drainDeps(h, catalog));
    expect(await h.store.getDoc('outbox/task-old')).toMatchObject({
      status: 'failed',
      lastError: expect.stringMatching(/changed in Stripe now/),
    });
    expect(catalog.calls).toEqual([]);
  });
});

describe('refreshPlanPrices', () => {
  it('reads every plan’s link again, for when a price was changed in Stripe', async () => {
    const h = await makeHarness();
    const catalog = new InMemoryPlanCatalog()
      .setLink(GROWTH_LINK, growthPrice())
      .setLink(STARTER_LINK, growthPrice({ tier: 'starter', pence: 4_900, priceId: 'price_starter' }));
    await saveLinks(h, { growth: GROWTH_LINK, starter: STARTER_LINK });
    await runDrainOnce(drainDeps(h, catalog));

    // Changed in Stripe: the link now sells a new price.
    catalog.setLink(GROWTH_LINK, growthPrice({ pence: 14_900, priceId: 'price_growth_new' }));
    await expect(h.run(founder, { type: 'refreshPlanPrices', payload: {}, requestId: 'r-refresh' })).resolves.toEqual({
      tiers: ['starter', 'growth'],
    });
    await runDrainOnce(drainDeps(h, catalog));
    expect(await h.store.getDoc('platformConfig/billing')).toMatchObject({
      monthlyPricePence: { growth: 14_900, starter: 4_900 },
    });
  });

  it('needs a link to read, and is the founder’s alone', async () => {
    const h = await makeHarness();
    await expectAppError(h.run(founder, { type: 'refreshPlanPrices', payload: {}, requestId: 'r-none' }), 'invalid-payload');
    await saveLinks(h, { growth: GROWTH_LINK });
    await expectAppError(h.run('ship-owner', { type: 'refreshPlanPrices', payload: {}, requestId: 'r-x' }), 'forbidden');
  });
});

describe('importPlanLinks — fill links from Stripe', () => {
  it('fills each plan found at Stripe with its live link and price, and says which it could not find', async () => {
    const h = await makeHarness();
    await saveLinks(h, { fleet: 'https://buy.stripe.com/hand_fleet' });
    const catalog = new InMemoryPlanCatalog()
      .setLink('https://buy.stripe.com/live_growth', growthPrice(), { madeFor: 'growth' })
      .setLink('https://buy.stripe.com/live_starter', growthPrice({ tier: 'starter', pence: 4_900, priceId: 'price_s' }))
      .setLink('https://buy.stripe.com/off', growthPrice({ tier: 'driver_new', linkActive: false }));
    await h.run(founder, { type: 'importPlanLinks', payload: {}, requestId: 'r-import' });
    expect(await h.store.getDoc('platformConfig/linkImport')).toMatchObject({ status: 'looking' });

    await runDrainOnce(drainDeps(h, catalog));

    expect(await h.store.getDoc('platformConfig/billing')).toMatchObject({
      paymentLinks: {
        growth: 'https://buy.stripe.com/live_growth',
        starter: 'https://buy.stripe.com/live_starter',
        // Not found at Stripe: left as it was.
        fleet: 'https://buy.stripe.com/hand_fleet',
      },
      monthlyPricePence: { growth: 12_900, starter: 4_900 },
    });
    expect(await h.store.getDoc('platformConfig/planPrices')).toMatchObject({
      growth: { status: 'done', pence: 12_900, link: 'https://buy.stripe.com/live_growth' },
    });
    const done = await h.store.getDoc('platformConfig/linkImport');
    expect(done).toMatchObject({ status: 'done', found: ['starter', 'growth'] });
    // Every link found shows the renewal terms beside its pay button.
    expect(catalog.terms.get('https://buy.stripe.com/live_starter')).toMatch(/^This subscription renews automatically at £49\.00 every month/);
    expect(catalog.terms.has('https://buy.stripe.com/live_growth')).toBe(true);
    expect(done?.missing).toEqual(expect.arrayContaining(['fleet', 'driver_new', 'dual_operator']));
  });

  it('says why when it cannot look, and only one lookup runs at a time', async () => {
    const h = await makeHarness();
    await h.run(founder, { type: 'importPlanLinks', payload: {}, requestId: 'r-1' });
    await expectAppError(h.run(founder, { type: 'importPlanLinks', payload: {}, requestId: 'r-2' }), 'conflict');
    await runDrainOnce(drainDeps(h, null));
    expect(await h.store.getDoc('platformConfig/linkImport')).toMatchObject({
      status: 'failed',
      lastError: expect.stringMatching(/no Stripe key/),
    });
    await expectAppError(h.run('ship-owner', { type: 'importPlanLinks', payload: {}, requestId: 'r-3' }), 'forbidden');
  });
});

describe('a price made by hand in the Stripe Dashboard, with no plan tag', () => {
  it('is accepted for the plan whose row its link was pasted into, and remembered as that plan’s', async () => {
    const h = await makeHarness();
    const catalog = new InMemoryPlanCatalog().setLink(GROWTH_LINK, growthPrice({ tier: null, priceId: 'price_hand' }));
    await saveLinks(h, { growth: GROWTH_LINK });
    await runDrainOnce(drainDeps(h, catalog));
    expect(await h.store.getDoc('platformConfig/planPrices')).toMatchObject({ growth: { status: 'done', pence: 12_900 } });
    expect(await h.store.getDoc('platformConfig/pricePlans')).toEqual({ price_hand: 'growth' });
  });

  it('keeps every price it has known as the plan’s, after the plan’s link has moved on', async () => {
    const h = await makeHarness();
    const catalog = new InMemoryPlanCatalog()
      .setLink(GROWTH_LINK, growthPrice({ tier: null, priceId: 'price_hand' }))
      .setLink('https://buy.stripe.com/growth_2', growthPrice({ tier: null, priceId: 'price_hand_2', pence: 13_900 }));
    await saveLinks(h, { growth: GROWTH_LINK });
    await runDrainOnce(drainDeps(h, catalog));
    await saveLinks(h, { growth: 'https://buy.stripe.com/growth_2' });
    await runDrainOnce(drainDeps(h, catalog));
    expect(await h.store.getDoc('platformConfig/pricePlans')).toEqual({ price_hand: 'growth', price_hand_2: 'growth' });
  });

  it('is found by “Fill links from Stripe” when its product is named after the plan', async () => {
    const h = await makeHarness();
    const catalog = new InMemoryPlanCatalog()
      .setLink('https://buy.stripe.com/g', growthPrice({ tier: null, priceId: 'price_g', productName: 'MyBackHaul Growth' }))
      .setLink('https://buy.stripe.com/dp', growthPrice({ tier: null, priceId: 'price_dp', pence: 2_499, productName: 'Driver Pro' }))
      .setLink('https://buy.stripe.com/x', growthPrice({ tier: null, priceId: 'price_x', productName: 'Something else' }));
    await h.run(founder, { type: 'importPlanLinks', payload: {}, requestId: 'r-import' });
    await runDrainOnce(drainDeps(h, catalog));
    expect(await h.store.getDoc('platformConfig/billing')).toMatchObject({
      paymentLinks: { growth: 'https://buy.stripe.com/g', driver_pro: 'https://buy.stripe.com/dp' },
    });
    expect(await h.store.getDoc('platformConfig/pricePlans')).toEqual({ price_g: 'growth', price_dp: 'driver_pro' });
  });
});

