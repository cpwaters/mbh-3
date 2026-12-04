import { describe, expect, it } from 'vitest';
import { AppError, FOUNDER_EMAIL, MAX_OUTBOX_ATTEMPTS, type Vehicle } from '@mbh/domain';
import {
  InMemoryGeocoder,
  InMemoryMailer,
  InMemoryObjectStorage,
  InMemoryRouteProvider,
  InMemoryVehicleRegistry,
} from '@mbh/provider-mocks';
import { runDrainOnce, type DrainDeps } from './drain.js';
import { makeHarness, type Harness } from './test-harness.js';

// Carriers' vehicles checked against DVLA: queued by the actions, asked by
// the drain, recorded on the vehicle.

const founder = { actorId: 'founder-1', email: FOUNDER_EMAIL };
let request = 0;
const rid = () => `r-${++request}`;

const vehicle = (over: Record<string, unknown> = {}) => ({
  carrierTenantId: 'carrier-1',
  registration: 'ab12 cde',
  make: 'Volvo',
  model: 'FH16',
  year: 2020,
  vin: '',
  vehicleType: 'unit',
  vehicleConfiguration: '',
  ...over,
});

const switchOn = (h: Harness) =>
  h.run(founder, { type: 'setFeatureFlag', payload: { feature: 'vehicleChecks', enabled: true }, requestId: rid() });

async function addVehicle(h: Harness, over: Record<string, unknown> = {}): Promise<string> {
  const res = await h.run('car-owner', { type: 'addVehicle', payload: vehicle(over), requestId: rid() });
  return res.vehicleId as string;
}

const getVehicle = async (h: Harness, id: string) => (await h.store.getDoc(`tenants/carrier-1/vehicles/${id}`)) as Vehicle | null;
const checkTasks = (h: Harness) =>
  h.store.query({ collection: 'outbox', filters: [{ field: 'type', op: '==', value: 'checkVehicle' }] });

function drainDeps(h: Harness, registry: InMemoryVehicleRegistry | null, now = '2026-11-30T12:00:00.000Z'): DrainDeps {
  let n = 0;
  return {
    store: h.store,
    geocoder: new InMemoryGeocoder(),
    routeProvider: new InMemoryRouteProvider(),
    mailer: new InMemoryMailer(),
    objectStorage: new InMemoryObjectStorage(),
    planCatalog: null,
    vehicleRegistry: registry,
    subscriptions: null,
    accounts: null,
    fuelPrices: null,
    now: () => now,
    newId: (prefix: string) => `${prefix}-drain-${++n}`,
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

const DAF = { make: 'VOLVO', colour: 'WHITE', taxStatus: 'Taxed', taxDueDate: '2027-06-01', motStatus: 'Valid', motExpiry: '2027-03-12' };

describe('adding a vehicle', () => {
  it('queues nothing while DVLA checks are switched off', async () => {
    const h = await makeHarness();
    const id = await addVehicle(h);
    expect(await checkTasks(h)).toHaveLength(0);
    expect((await getVehicle(h, id))?.dvlaQueuedAt).toBeUndefined();
  });

  it('queues a DVLA check once switched on, but not for a trailer', async () => {
    const h = await makeHarness();
    await switchOn(h);
    const id = await addVehicle(h);
    await addVehicle(h, { registration: '', make: '', model: '', year: 0, vehicleType: 'trailer', trailerNumber: 'T12', vehicleConfiguration: 'box' });
    const tasks = await checkTasks(h);
    expect(tasks.map((t) => t.data)).toEqual([expect.objectContaining({ tenantId: 'carrier-1', vehicleId: id, status: 'pending' })]);
    expect((await getVehicle(h, id))?.dvlaQueuedAt).toBeDefined();
  });
});

describe('the drain — checkVehicle', () => {
  it('records what DVLA says on the vehicle, as a system action', async () => {
    const h = await makeHarness();
    await switchOn(h);
    const id = await addVehicle(h);
    const registry = new InMemoryVehicleRegistry({ AB12CDE: DAF });

    expect((await runDrainOnce(drainDeps(h, registry))).checked).toBe(1);
    expect(registry.lookups).toEqual(['AB12CDE']);
    expect((await getVehicle(h, id))?.dvla).toEqual({
      checkedAt: '2026-11-30T12:00:00.000Z',
      registration: 'AB12CDE',
      found: true,
      vehicle: DAF,
    });
    const audit = await h.store.query({ collection: 'audit', filters: [{ field: 'action', op: '==', value: 'checkVehicle' }] });
    expect(audit.map((a) => a.data)).toEqual([
      expect.objectContaining({ source: 'system', tenantId: 'carrier-1', vehicleId: id, found: true }),
    ]);
    expect(JSON.stringify(audit[0]?.data)).not.toMatch(/AB12/);
  });

  it('records a plate DVLA does not know as not found', async () => {
    const h = await makeHarness();
    await switchOn(h);
    const id = await addVehicle(h);
    await runDrainOnce(drainDeps(h, new InMemoryVehicleRegistry()));
    expect((await getVehicle(h, id))?.dvla).toMatchObject({ found: false });
  });

  it('tries again when DVLA is busy, and gives up after the last attempt', async () => {
    const h = await makeHarness();
    await switchOn(h);
    await addVehicle(h);
    const registry = new InMemoryVehicleRegistry({ AB12CDE: DAF });
    for (let i = 0; i < MAX_OUTBOX_ATTEMPTS; i++) {
      registry.failOnce('DVLA returned HTTP 429');
      await runDrainOnce(drainDeps(h, registry));
    }
    const [task] = await checkTasks(h);
    expect(task?.data).toMatchObject({ status: 'failed', lastError: 'DVLA returned HTTP 429' });
  });

  it('fails with the reason when the server has no DVLA key', async () => {
    const h = await makeHarness();
    await switchOn(h);
    await addVehicle(h);
    expect((await runDrainOnce(drainDeps(h, null))).failed).toBe(1);
    const [task] = await checkTasks(h);
    expect(task?.data).toMatchObject({ status: 'failed', lastError: expect.stringMatching(/DVLA_VES_API_KEY/) });
  });

  it('skips a vehicle retired before its check came round', async () => {
    const h = await makeHarness();
    await switchOn(h);
    const id = await addVehicle(h);
    await h.run('car-owner', { type: 'retireVehicle', payload: { carrierTenantId: 'carrier-1', vehicleId: id }, requestId: rid() });
    const registry = new InMemoryVehicleRegistry({ AB12CDE: DAF });
    expect((await runDrainOnce(drainDeps(h, registry))).skipped).toBe(1);
    expect(registry.lookups).toEqual([]);
  });
});

describe('recheckVehicle', () => {
  it('lets a member of the fleet ask again, but not twice within the hour', async () => {
    const h = await makeHarness();
    await switchOn(h);
    const id = await addVehicle(h);
    // Just added, so just queued.
    const err = await expectAppError(
      h.run('driver-1', { type: 'recheckVehicle', payload: { carrierTenantId: 'carrier-1', vehicleId: id }, requestId: rid() }),
      'conflict'
    );
    expect(err.message).toMatch(/last hour/);
  });

  it('is for the vehicle’s own company only', async () => {
    const h = await makeHarness();
    await switchOn(h);
    const id = await addVehicle(h);
    await expectAppError(
      h.run('ship-owner', { type: 'recheckVehicle', payload: { carrierTenantId: 'carrier-1', vehicleId: id }, requestId: rid() }),
      'forbidden'
    );
  });

  it('is refused while checks are switched off', async () => {
    const h = await makeHarness();
    const id = await addVehicle(h);
    await expectAppError(
      h.run('car-owner', { type: 'recheckVehicle', payload: { carrierTenantId: 'carrier-1', vehicleId: id }, requestId: rid() }),
      'conflict'
    );
  });
});

describe('checkAllVehicles', () => {
  it('queues every vehicle added before checks were switched on, once', async () => {
    const h = await makeHarness();
    const a = await addVehicle(h);
    const b = await addVehicle(h, { registration: 'xy34 zzz' });
    await switchOn(h);

    const first = await h.run(founder, { type: 'checkAllVehicles', payload: {}, requestId: rid() });
    expect(first).toMatchObject({ queued: 2, remaining: 0 });
    expect((await checkTasks(h)).map((t) => t.data.vehicleId).sort()).toEqual([a, b].sort());

    // Pressed again straight away: they are already queued.
    expect(await h.run(founder, { type: 'checkAllVehicles', payload: {}, requestId: rid() })).toMatchObject({ queued: 0 });
  });

  it('is the founder’s alone', async () => {
    const h = await makeHarness();
    await switchOn(h);
    await expectAppError(h.run('car-owner', { type: 'checkAllVehicles', payload: {}, requestId: rid() }), 'forbidden');
  });
});
