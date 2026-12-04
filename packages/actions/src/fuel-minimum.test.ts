import { describe, expect, it } from 'vitest';
import { AppError, FOUNDER_EMAIL, type FuelIndex, type GeoPoint, type Load } from '@mbh/domain';
import { InMemoryGeocoder, InMemoryMailer, InMemoryObjectStorage, InMemoryRouteProvider } from '@mbh/provider-mocks';
import { runDrainOnce, type DrainDeps } from './drain.js';
import { makeHarness, validPostLoadPayload, type Harness } from './test-harness.js';

// The minimum load price: no load for less than the diesel for its loaded
// leg, in the vehicle size the shipper chose, at the collection area's median.

const founder = { actorId: 'founder-1', email: FOUNDER_EMAIL };
let request = 0;
const rid = () => `r-${++request}`;

const INDEX: FuelIndex = {
  updatedAt: '2026-11-30T12:00:00.000Z',
  ukMedianPence: 188.7,
  forecourts: 8059,
  areas: { M: { medianPence: 186.9, count: 113 } },
};

// 208 miles in an artic at 186.9p: 117.2 L → £218.95 → minimum £219.
const MIN_ARTIC_208 = 21_900;

const details = (over: Record<string, unknown> = {}) => ({
  sourceCompanyName: 'Tesco DC',
  destinationCompanyName: 'Asda',
  sourceContact: { name: 'A', email: 'a@x.test', phone: '' },
  destinationContact: { name: 'B', email: 'b@x.test', phone: '' },
  pickupTime: '09:00',
  deliveryTime: '15:00',
  distanceMiles: 208,
  volumeM3: 0,
  specialInstructions: '',
  vehicleSizes: ['artic'],
  vehicleTypes: [],
  paymentType: { invoiced: true, instantPayment: false },
  ...over,
});

async function setUp(opts: { on?: boolean; index?: boolean } = {}): Promise<Harness> {
  const h = await makeHarness();
  if (opts.on !== false) {
    await h.run(founder, { type: 'setFeatureFlag', payload: { feature: 'fuelMinimum', enabled: true }, requestId: rid() });
  }
  if (opts.index !== false) {
    await h.store.runBatch([{ kind: 'set', path: 'platformConfig/fuelIndex', data: { ...INDEX } }]);
  }
  return h;
}

const post = (h: Harness, price: number, over: Record<string, unknown> = {}) =>
  h.run('ship-owner', {
    type: 'postLoad',
    payload: validPostLoadPayload({ priceGbpPence: price, postingDetails: details(over) }),
    requestId: rid(),
  });

async function expectAppError(promise: Promise<unknown>, code: string): Promise<AppError> {
  const err = await promise.then(
    () => null,
    (e: unknown) => e
  );
  expect(err).toBeInstanceOf(AppError);
  expect((err as AppError).code).toBe(code);
  return err as AppError;
}

describe('posting a load with the minimum switched on', () => {
  it('refuses a price below the diesel for the run, and says what the minimum is and why', async () => {
    const h = await setUp();
    const err = await expectAppError(post(h, MIN_ARTIC_208 - 100), 'invalid-payload');
    expect(err.message).toBe(
      'The least this load can be posted for is £219.00: the diesel for 208 miles in an artic at 186.9p a litre (the median in M postcodes).'
    );
  });

  it('takes the minimum itself, and keeps what it was checked against on the load', async () => {
    const h = await setUp();
    const { loadId } = await post(h, MIN_ARTIC_208);
    const load = (await h.store.getDoc(`loads/${loadId as string}`)) as unknown as Load;
    expect(load.fuelFloor).toEqual({ minimumPence: MIN_ARTIC_208, pencePerLitre: 186.9, area: 'M', distanceMiles: 208, vehicleSize: 'artic' });
  });

  it('sets a lower minimum for a smaller vehicle', async () => {
    const h = await setUp();
    // A van: 30.1 L at 186.9p = £56.27 → £57.
    await post(h, 5_700, { vehicleSizes: ['van'] });
    await expectAppError(post(h, 5_600, { vehicleSizes: ['van'] }), 'invalid-payload');
  });

  it('needs exactly one vehicle size and a worked-out distance', async () => {
    const h = await setUp();
    for (const vehicleSizes of [[], ['van', 'artic'], ['spaceship']]) {
      const err = await expectAppError(post(h, 100_000, { vehicleSizes }), 'invalid-payload');
      expect(err.message).toMatch(/one vehicle size/);
    }
    expect((await expectAppError(post(h, 100_000, { distanceMiles: 0 }), 'invalid-payload')).message).toMatch(/distance/);
    // The old short form, with no posting details at all.
    await expectAppError(
      h.run('ship-owner', { type: 'postLoad', payload: validPostLoadPayload({ priceGbpPence: 100_000 }), requestId: rid() }),
      'invalid-payload'
    );
  });

  it('lets a load through when there are no diesel prices to check against yet', async () => {
    const h = await setUp({ index: false });
    await post(h, 100);
  });
});

describe('posting a load with the minimum switched off', () => {
  it('changes nothing', async () => {
    const h = await setUp({ on: false });
    const { loadId } = await post(h, 100, { vehicleSizes: [] });
    expect(((await h.store.getDoc(`loads/${loadId as string}`)) as unknown as Load).fuelFloor).toBeUndefined();
  });
});

// The backstop: the drain's own route, a minute after posting.
const TRAFFORD: GeoPoint = { lat: 53.4673, lng: -2.2915 };
const LEITH: GeoPoint = { lat: 55.9758, lng: -3.1706 };

function drainDeps(h: Harness, routeMeters: number): DrainDeps {
  let n = 0;
  return {
    store: h.store,
    geocoder: new InMemoryGeocoder({ 'M17 1WS': TRAFFORD, 'EH6 6JJ': LEITH }),
    routeProvider: new InMemoryRouteProvider().set(TRAFFORD, LEITH, { distanceMeters: routeMeters, durationSeconds: 4 * 3600 }),
    mailer: new InMemoryMailer(),
    objectStorage: new InMemoryObjectStorage(),
    planCatalog: null,
    fuelPrices: null,
    vehicleRegistry: null,
    subscriptions: null,
    accounts: null,
    now: () => '2026-11-30T12:05:00.000Z',
    newId: (p) => `${p}-drain-${++n}`,
  };
}

describe('the drain’s backstop', () => {
  it('leaves a fairly priced load on the board', async () => {
    const h = await setUp();
    const { loadId } = await post(h, MIN_ARTIC_208);
    await runDrainOnce(drainDeps(h, 210 * 1609.344)); // the server's route is a touch longer
    expect(await h.store.getDoc(`listings/${loadId as string}`)).not.toBeNull();
    expect(((await h.store.getDoc(`loads/${loadId as string}`)) as unknown as Load).fuelHold).toBeUndefined();
  });

  it('takes a load off the board when the real route shows its price is clearly below the diesel', async () => {
    const h = await setUp();
    // The form said 208 miles; the real route is 400. £219 against a £422 minimum.
    const { loadId } = await post(h, MIN_ARTIC_208);
    await runDrainOnce(drainDeps(h, 400 * 1609.344));
    const id = loadId as string;
    expect(await h.store.getDoc(`listings/${id}`)).toBeNull();
    expect(((await h.store.getDoc(`loads/${id}`)) as unknown as Load).fuelHold).toEqual({
      minimumPence: 42_200,
      distanceMiles: 400,
      heldAt: '2026-11-30T12:05:00.000Z',
    });
    const audit = await h.store.query({ collection: 'audit', filters: [{ field: 'action', op: '==', value: 'holdLoadBelowFuelCost' }] });
    expect(audit).toHaveLength(1);

    // And no carrier can take it while it is held.
    await expectAppError(
      h.run('driver-1', { type: 'acceptLoad', payload: { loadId: id, carrierTenantId: 'carrier-1' }, requestId: rid() }),
      'conflict'
    );
  });

  it('allows for a small difference between the form’s route and the server’s', async () => {
    const h = await setUp();
    const { loadId } = await post(h, MIN_ARTIC_208);
    await runDrainOnce(drainDeps(h, 225 * 1609.344)); // 8% longer: within the 10%
    expect(await h.store.getDoc(`listings/${loadId as string}`)).not.toBeNull();
  });
});
