import { describe, expect, it } from 'vitest';
import { AppError, type Job, type Member, type Tenant } from '@mbh/domain';
import {
  InMemoryAccountDirectory,
  InMemoryGeocoder,
  InMemoryMailer,
  InMemoryObjectStorage,
  InMemoryRouteProvider,
  InMemorySubscriptionManager,
} from '@mbh/provider-mocks';
import { runDrainOnce, type DrainDeps } from './drain.js';
import { makeHarness, type Harness } from './test-harness.js';

// Delete my account: refused while it would leave a load or a company in the
// lurch; otherwise access ends at once and the drain erases the person,
// keeping the business records with "Deleted user" in their place.

let request = 0;
let ids = 0;
const NOW = '2026-12-04T12:00:00.000Z';

const deleteAccount = (h: Harness, actor: string, confirm = 'DELETE') =>
  h.run(actor, { type: 'deleteAccount', payload: { confirm }, requestId: `r-del-${++request}` });

function drainDeps(h: Harness, opts: { subs?: InMemorySubscriptionManager | null; accounts?: InMemoryAccountDirectory } = {}): DrainDeps {
  return {
    store: h.store,
    geocoder: new InMemoryGeocoder(),
    routeProvider: new InMemoryRouteProvider(),
    mailer: new InMemoryMailer(),
    objectStorage: new InMemoryObjectStorage(),
    planCatalog: null,
    vehicleRegistry: null,
    fuelPrices: null,
    subscriptions: opts.subs === undefined ? null : opts.subs,
    accounts: opts.accounts ?? new InMemoryAccountDirectory(),
    now: () => NOW,
    newId: (prefix: string) => `${prefix}-drain-${++ids}`,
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

const profile = (actorId: string, first: string, last: string, email: string, username = '') => ({
  actorId,
  username,
  firstName: first,
  lastName: last,
  displayName: `${first} ${last}`,
  email,
  dateOfBirth: '1980-01-01',
  companyName: '',
  companyRegistrationNumber: '',
  companyAddress: { line1: '', line2: '', town: '', county: '', postcode: '' },
  companyContact: { name: `${first} ${last}`, email, phone: '07700 900123' },
  vatNumber: '',
  drivingLicenseNumber: 'WATER801010C99AB',
  quantityOfVehicles: 0,
  paymentType: { invoiced: true, instantPayment: false },
  rating: 0,
  image: '',
  updatedAt: NOW,
});

function job(jobId: string, status: Job['status'], over: Partial<Job> = {}): Job {
  return {
    jobId,
    loadId: `load-${jobId}`,
    shipperTenantId: 'shipper-1',
    carrierTenantId: 'carrier-1',
    driverActorId: 'driver-1',
    status,
    createdAt: NOW,
    origin: { line1: '1 A St', town: 'Trafford', postcode: 'M17 1WS' },
    destination: { line1: '2 B St', town: 'Leith', postcode: 'EH6 6JJ' },
    priceGbpPence: 50_000,
    carrierContact: {
      companyName: 'Waters Haulage',
      contactName: 'Carrier Owner',
      email: 'owner@waters.test',
      driverName: 'Chris Waters',
    },
    ...over,
  };
}

describe('asking to delete an account', () => {
  it('needs DELETE typed to confirm', async () => {
    const h = await makeHarness();
    expect((await expectAppError(deleteAccount(h, 'driver-1', 'delete'), 'invalid-payload')).message).toMatch(/Type DELETE/);
  });

  it('is refused while the person is driving a load', async () => {
    const h = await makeHarness();
    await h.store.runBatch([{ kind: 'create', path: 'jobs/job-1', data: { ...job('job-1', 'in_transit') } }]);
    expect((await expectAppError(deleteAccount(h, 'driver-1'), 'conflict')).message).toMatch(/load on the go/);
  });

  it('is refused for the only owner of a company that has other members', async () => {
    const h = await makeHarness();
    expect((await expectAppError(deleteAccount(h, 'ship-owner'), 'conflict')).message).toBe(
      'You are the only owner of Acme. Ask MyBackHaul to make someone else its owner, then delete your account.'
    );
  });

  it('ends the person’s access at once', async () => {
    const h = await makeHarness();
    await h.store.runBatch([{ kind: 'create', path: 'userProfiles/driver-1', data: profile('driver-1', 'Chris', 'Waters', 'chris@x.test') }]);
    await deleteAccount(h, 'driver-1');
    expect(await h.store.getDoc('tenants/carrier-1/members/driver-1')).toMatchObject({ status: 'disabled' });
    expect(await h.store.getDoc('userProfiles/driver-1')).toMatchObject({ deletionRequestedAt: expect.any(String) });
    await expectAppError(deleteAccount(h, 'driver-1'), 'conflict'); // already on its way
  });
});

describe('erasing a driver in a company that carries on', () => {
  it('keeps the jobs with “Deleted user”, deletes the location trail, and leaves the company and others alone', async () => {
    const h = await makeHarness();
    await h.store.runBatch([
      { kind: 'create', path: 'userProfiles/driver-1', data: profile('driver-1', 'Chris', 'Waters', 'chris@x.test', 'chrisw') },
      { kind: 'create', path: 'usernames/chrisw', data: { usernameKey: 'chrisw', username: 'chrisw', actorId: 'driver-1', claimedAt: NOW } },
      { kind: 'create', path: 'jobs/job-1', data: { ...job('job-1', 'delivered') } },
      { kind: 'create', path: 'jobs/job-2', data: { ...job('job-2', 'delivered', { driverActorId: 'driver-2', carrierContact: { companyName: 'Waters Haulage', driverName: 'Second Driver' } }) } },
      { kind: 'create', path: 'jobs/job-1/events/e1', data: { eventId: 'e1', jobId: 'job-1', type: 'job.routePoint', at: NOW, actorId: 'driver-1', source: 'member', detail: { lat: 53.4, lng: -2.2 } } },
      { kind: 'create', path: 'jobs/job-1/events/e2', data: { eventId: 'e2', jobId: 'job-1', type: 'job.delivered', at: NOW, actorId: 'driver-1', source: 'member' } },
      { kind: 'create', path: 'audit/a1', data: { auditId: 'a1', action: 'recordRoutePoint', actorId: 'driver-1', at: NOW, source: 'member', jobId: 'job-1', lat: 53.4, lng: -2.2 } },
    ]);
    const accounts = new InMemoryAccountDirectory().add('driver-1', 'driver-2');
    await deleteAccount(h, 'driver-1');
    const summary = await runDrainOnce(drainDeps(h, { accounts }));
    expect(summary.erased).toBe(1);

    expect(((await h.store.getDoc('jobs/job-1')) as unknown as Job).carrierContact).toEqual({
      companyName: 'Waters Haulage',
      contactName: 'Carrier Owner',
      email: 'owner@waters.test',
      driverName: 'Deleted user',
    });
    expect(((await h.store.getDoc('jobs/job-2')) as unknown as Job).carrierContact?.driverName).toBe('Second Driver');
    expect(await h.store.getDoc('jobs/job-1/events/e1')).toBeNull();
    expect(await h.store.getDoc('jobs/job-1/events/e2')).not.toBeNull();
    const audit = await h.store.getDoc('audit/a1');
    expect(audit).toMatchObject({ action: 'recordRoutePoint', jobId: 'job-1', erased: true });
    expect(audit).not.toHaveProperty('lat');

    expect(await h.store.getDoc('userProfiles/driver-1')).toBeNull();
    expect(await h.store.getDoc('usernames/chrisw')).toBeNull();
    expect(await h.store.getDoc('tenants/carrier-1/members/driver-1')).toMatchObject({ displayName: 'Deleted user', status: 'disabled', deletedAt: NOW });
    expect((await h.store.getDoc('tenants/carrier-1/members/driver-2')) as unknown as Member).toMatchObject({ status: 'active' });
    expect((await h.store.getDoc('tenants/carrier-1')) as unknown as Tenant).not.toHaveProperty('status');
    expect([...accounts.logins]).toEqual(['driver-2']);

    const done = await h.store.query({ collection: 'audit', filters: [{ field: 'action', op: '==', value: 'deleteAccount' }] });
    // The person's own request, and the drain's record that it is done: neither names them.
    expect(done).toHaveLength(2);
    expect(JSON.stringify(done)).not.toMatch(/Chris|chris@/);
  });
});

describe('erasing the only member of a company', () => {
  async function solo(): Promise<Harness> {
    const h = await makeHarness();
    await h.store.runBatch([
      {
        kind: 'create',
        path: 'tenants/solo-1',
        data: {
          tenantId: 'solo-1',
          name: 'Solo Freight',
          capabilities: ['shipper'],
          createdAt: NOW,
          billing: { stripeCustomerId: 'cus_9', stripeSubscriptionId: 'sub_9', tier: 'starter', status: 'active', cancelAtPeriodEnd: false, override: null },
        },
      },
      { kind: 'create', path: 'tenants/solo-1/members/solo', data: { tenantId: 'solo-1', actorId: 'solo', role: 'owner', status: 'active', displayName: 'Sam Solo', createdAt: NOW } },
      { kind: 'create', path: 'userProfiles/solo', data: profile('solo', 'Sam', 'Solo', 'sam@solo.test') },
      { kind: 'create', path: 'tenants/solo-1/addressBook/a1', data: { entryId: 'a1', tenantId: 'solo-1', companyName: 'Depot' } },
      { kind: 'create', path: 'invites/inv-1', data: { inviteId: 'inv-1', status: 'pending', note: '', createdAt: NOW, createdBy: 'solo', createdByTenantId: 'solo-1', expiresAt: NOW } },
      {
        kind: 'create',
        path: 'loads/load-open',
        data: {
          loadId: 'load-open',
          tenantId: 'solo-1',
          status: 'available',
          postingDetails: {
            sourceCompanyName: 'Solo Freight',
            destinationCompanyName: 'Asda',
            sourceContact: { name: 'Sam Solo', email: 'sam@solo.test', phone: '' },
            destinationContact: { name: 'Goods In', email: 'goods@asda.test', phone: '' },
          },
        },
      },
      { kind: 'create', path: 'listings/load-open', data: { loadId: 'load-open', tenantId: 'solo-1' } },
    ]);
    return h;
  }

  it('stops its plan at once, withdraws its loads, closes it, and erases the person', async () => {
    const h = await solo();
    const subs = new InMemorySubscriptionManager().set('sub_9', { status: 'active', cancelAtPeriodEnd: false, currentPeriodEnd: null });
    const accounts = new InMemoryAccountDirectory().add('solo');
    const result = await deleteAccount(h, 'solo');
    expect(result).toMatchObject({ closing: ['Solo Freight'] });

    await runDrainOnce(drainDeps(h, { subs, accounts }));

    expect(subs.calls).toEqual(['end:sub_9']);
    const tenant = (await h.store.getDoc('tenants/solo-1')) as unknown as Tenant;
    expect(tenant).toMatchObject({ status: 'closed', closedAt: NOW, billing: { status: 'canceled' } });
    expect(await h.store.getDoc('loads/load-open')).toMatchObject({
      status: 'cancelled',
      postingDetails: {
        sourceContact: { name: '', email: '', phone: '' },
        destinationContact: { name: 'Goods In', email: 'goods@asda.test', phone: '' },
      },
    });
    expect(await h.store.getDoc('listings/load-open')).toBeNull();
    expect(await h.store.getDoc('tenants/solo-1/addressBook/a1')).toBeNull();
    expect(await h.store.getDoc('invites/inv-1')).toMatchObject({ status: 'revoked' });
    expect(await h.store.getDoc('userProfiles/solo')).toBeNull();
    expect(accounts.logins.size).toBe(0);
  });

  it('is refused while the company has a load on the go', async () => {
    const h = await solo();
    await h.store.runBatch([{ kind: 'create', path: 'jobs/job-s', data: { ...job('job-s', 'collected', { shipperTenantId: 'solo-1' }) } }]);
    expect((await expectAppError(deleteAccount(h, 'solo'), 'conflict')).message).toMatch(/Solo Freight has a load on the go/);
  });

  it('carries on from the step that failed, without stopping the plan twice', async () => {
    const h = await solo();
    const subs = new InMemorySubscriptionManager().set('sub_9', { status: 'active', cancelAtPeriodEnd: false, currentPeriodEnd: null });
    const accounts = new InMemoryAccountDirectory().add('solo').failOnce('Auth is down');
    await deleteAccount(h, 'solo');
    expect((await runDrainOnce(drainDeps(h, { subs, accounts }))).retried).toBe(1);
    const [task] = await h.store.query({ collection: 'outbox', filters: [{ field: 'type', op: '==', value: 'deleteAccount' }] });
    expect(task?.data).toMatchObject({ status: 'pending', step: 'login', lastError: 'Auth is down' });

    expect((await runDrainOnce(drainDeps(h, { subs, accounts }))).erased).toBe(1);
    expect(subs.calls).toEqual(['end:sub_9']);
    expect(accounts.logins.size).toBe(0);
  });

  it('will not leave a paid plan running: with no Stripe key it stops and says so', async () => {
    const h = await solo();
    await deleteAccount(h, 'solo');
    await runDrainOnce(drainDeps(h, { subs: null }));
    const failed = await h.store.query({ collection: 'audit', filters: [{ field: 'action', op: '==', value: 'deleteAccount.failed' }] });
    expect(failed.map((a) => a.data)).toEqual([expect.objectContaining({ step: 'subscriptions', lastError: expect.stringMatching(/no Stripe key/) })]);
    expect(await h.store.getDoc('userProfiles/solo')).not.toBeNull();
  });
});
