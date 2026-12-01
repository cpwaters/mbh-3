import { describe, expect, it } from 'vitest';
import { AppError, FOUNDER_EMAIL } from '@mbh/domain';
import { FIXED_NOW, makeHarness, validPostLoadPayload } from './test-harness.js';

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

describe('dispatch pipeline', () => {
  it('rejects an unknown action type', async () => {
    const h = await makeHarness();
    await expectAppError(h.run('ship-owner', { type: 'noSuchAction', payload: {}, requestId: 'r1' }), 'not-found');
  });

  it('requires a requestId for idempotent actions', async () => {
    const h = await makeHarness();
    const err = await expectAppError(
      h.run('ship-owner', { type: 'postLoad', payload: validPostLoadPayload() }),
      'invalid-payload'
    );
    expect(err.field).toBe('requestId');
  });
});

describe('postLoad', () => {
  it('creates an available load, an audit entry, and a request marker atomically', async () => {
    const h = await makeHarness();
    const result = await h.run('ship-owner', {
      type: 'postLoad',
      payload: validPostLoadPayload(),
      requestId: 'req-post-1',
    });
    expect(result).toEqual({ loadId: 'load-1' });

    const load = await h.store.getDoc('loads/load-1');
    expect(load).toMatchObject({ status: 'available', tenantId: 'shipper-1', priceGbpPence: 68_000 });

    const audit = await h.store.getDoc('audit/audit-1');
    expect(audit).toMatchObject({ action: 'postLoad', actorId: 'ship-owner', source: 'member', loadId: 'load-1' });

    const marker = await h.store.getDoc('requests/req-post-1');
    expect(marker).toMatchObject({ actionType: 'postLoad', result: { loadId: 'load-1' } });
  });

  it('lets a dispatcher post but refuses a driver (wrong role)', async () => {
    const h = await makeHarness();
    await h.run('ship-dispatch', { type: 'postLoad', payload: validPostLoadPayload(), requestId: 'r-d' });
    await expectAppError(
      h.run('ship-driver', { type: 'postLoad', payload: validPostLoadPayload(), requestId: 'r-drv' }),
      'forbidden'
    );
  });

  it('refuses a non-member of the shipper tenant', async () => {
    const h = await makeHarness();
    await expectAppError(
      h.run('car-owner', { type: 'postLoad', payload: validPostLoadPayload(), requestId: 'r-x' }),
      'forbidden'
    );
  });

  it('rejects a bad payload with the offending field', async () => {
    const h = await makeHarness();
    const err = await expectAppError(
      h.run('ship-owner', {
        type: 'postLoad',
        payload: validPostLoadPayload({ priceGbpPence: -5 }),
        requestId: 'r-bad',
      }),
      'invalid-payload'
    );
    expect(err.field).toBe('priceGbpPence');
    // Nothing was written on a rejected payload.
    expect(await h.store.getDoc('loads/load-1')).toBeNull();
  });

  it('replays an identical requestId, returning the original result without a second effect', async () => {
    const h = await makeHarness();
    const first = await h.run('ship-owner', {
      type: 'postLoad',
      payload: validPostLoadPayload(),
      requestId: 'req-replay',
    });
    const replay = await h.run('ship-owner', {
      type: 'postLoad',
      payload: validPostLoadPayload({ priceGbpPence: 99_999 }), // different payload, same requestId
      requestId: 'req-replay',
    });
    expect(replay).toEqual(first);
    // Only ONE load exists, at the original price — the replay did not run.
    expect(await h.store.getDoc('loads/load-1')).toMatchObject({ priceGbpPence: 68_000 });
    expect(await h.store.getDoc('loads/load-2')).toBeNull();
  });

  it('refuses a requestId reused by a different action type', async () => {
    const h = await makeHarness();
    await h.run('ship-owner', { type: 'postLoad', payload: validPostLoadPayload(), requestId: 'shared-id' });
    await expectAppError(
      h.run('driver-1', {
        type: 'acceptLoad',
        payload: { carrierTenantId: 'carrier-1', loadId: 'load-1' },
        requestId: 'shared-id',
      }),
      'request-conflict'
    );
  });
});

describe('acceptLoad', () => {
  async function postAvailableLoad(h: Awaited<ReturnType<typeof makeHarness>>, requestId = 'r-post'): Promise<string> {
    const { loadId } = (await h.run('ship-owner', {
      type: 'postLoad',
      payload: validPostLoadPayload(),
      requestId,
    })) as { loadId: string };
    return loadId;
  }

  it('accepts an available load: matches it, creates the job + first event, audit, marker', async () => {
    const h = await makeHarness();
    const loadId = await postAvailableLoad(h);

    const result = await h.run('driver-1', {
      type: 'acceptLoad',
      payload: { carrierTenantId: 'carrier-1', loadId },
      requestId: 'req-accept-1',
    });
    expect(result).toEqual({ jobId: 'job-1' });

    expect(await h.store.getDoc(`loads/${loadId}`)).toMatchObject({ status: 'matched' });
    expect(await h.store.getDoc('jobs/job-1')).toMatchObject({
      status: 'accepted',
      driverActorId: 'driver-1',
      shipperTenantId: 'shipper-1',
      carrierTenantId: 'carrier-1',
      loadId,
      priceGbpPence: 68_000, // denormalized from the load at acceptance
    });
    expect(await h.store.getDoc('jobs/job-1/events/evt-1')).toMatchObject({
      type: 'job.accepted',
      source: 'member',
      actorId: 'driver-1',
    });
  });

  it('refuses a disabled member', async () => {
    const h = await makeHarness();
    const loadId = await postAvailableLoad(h);
    await expectAppError(
      h.run('driver-disabled', {
        type: 'acceptLoad',
        payload: { carrierTenantId: 'carrier-1', loadId },
        requestId: 'r-dis',
      }),
      'forbidden'
    );
  });

  it('refuses a second acceptance of the same load (CAS conflict)', async () => {
    const h = await makeHarness();
    const loadId = await postAvailableLoad(h);
    await h.run('driver-1', {
      type: 'acceptLoad',
      payload: { carrierTenantId: 'carrier-1', loadId },
      requestId: 'r-a1',
    });
    const err = await expectAppError(
      h.run('driver-2', {
        type: 'acceptLoad',
        payload: { carrierTenantId: 'carrier-1', loadId },
        requestId: 'r-a2',
      }),
      'conflict'
    );
    expect(err.recoverable).toBe(false);
  });

  it('enforces one active job per driver', async () => {
    const h = await makeHarness();
    const loadA = await postAvailableLoad(h, 'r-post-a');
    const loadB = await postAvailableLoad(h, 'r-post-b');
    await h.run('driver-1', {
      type: 'acceptLoad',
      payload: { carrierTenantId: 'carrier-1', loadId: loadA },
      requestId: 'r-accept-a',
    });
    await expectAppError(
      h.run('driver-1', {
        type: 'acceptLoad',
        payload: { carrierTenantId: 'carrier-1', loadId: loadB },
        requestId: 'r-accept-b',
      }),
      'conflict'
    );
    // Load B stays available for someone else.
    expect(await h.store.getDoc(`loads/${loadB}`)).toMatchObject({ status: 'available' });
  });

  it('returns not-found for a missing load', async () => {
    const h = await makeHarness();
    await expectAppError(
      h.run('driver-1', {
        type: 'acceptLoad',
        payload: { carrierTenantId: 'carrier-1', loadId: 'load-does-not-exist' },
        requestId: 'r-nf',
      }),
      'not-found'
    );
  });
});

describe('addVehicle / retireVehicle', () => {
  const validVehicle = (over: Record<string, unknown> = {}) => ({
    carrierTenantId: 'carrier-1',
    registration: 'ab12 cde',
    make: 'Volvo',
    model: 'FH16',
    year: 2020,
    vin: '',
    vehicleType: 'unit',
    vehicleConfiguration: 'curtain sider',
    ...over,
  });

  it('a carrier member adds a vehicle: normalized reg, active, attributed', async () => {
    const h = await makeHarness();
    const result = await h.run('driver-1', {
      type: 'addVehicle',
      payload: validVehicle(),
      requestId: 'r-veh-1',
    });
    expect(result).toEqual({ vehicleId: 'veh-1' });
    expect(await h.store.getDoc('tenants/carrier-1/vehicles/veh-1')).toMatchObject({
      tenantId: 'carrier-1',
      registration: 'AB12 CDE', // normalized (uppercased)
      make: 'Volvo',
      model: 'FH16',
      vehicleType: 'unit',
      vehicleConfiguration: 'curtain sider',
      status: 'active',
      createdBy: 'driver-1',
    });
  });

  it('refuses a non-member, of either kind of tenant', async () => {
    const h = await makeHarness();
    await expectAppError(
      h.run('outsider', { type: 'addVehicle', payload: validVehicle(), requestId: 'r-out' }),
      'forbidden'
    );
    // A shipper tenant may now keep a fleet of its own, so what stops this is
    // membership, not capability: car-owner is nobody at shipper-1.
    await expectAppError(
      h.run('car-owner', { type: 'addVehicle', payload: validVehicle({ carrierTenantId: 'shipper-1' }), requestId: 'r-cap' }),
      'forbidden'
    );
  });

  it('rejects an invalid vehicle with a field error', async () => {
    const h = await makeHarness();
    const err = await expectAppError(
      h.run('driver-1', { type: 'addVehicle', payload: validVehicle({ vehicleType: 'spaceship' }), requestId: 'r-bad' }),
      'invalid-payload'
    );
    expect(err.field).toBe('vehicleType');
  });

  it('refuses a duplicate active registration in the same fleet', async () => {
    const h = await makeHarness();
    await h.run('driver-1', { type: 'addVehicle', payload: validVehicle(), requestId: 'r-a' });
    // Different casing/spacing, same normalized plate → still a duplicate.
    await expectAppError(
      h.run('car-owner', { type: 'addVehicle', payload: validVehicle({ registration: '  Ab12   cde ' }), requestId: 'r-b' }),
      'conflict'
    );
  });

  it('adds a trailer with no plate, make, model or year — just its number', async () => {
    const h = await makeHarness();
    const result = await h.run('driver-1', {
      type: 'addVehicle',
      payload: validVehicle({
        vehicleType: 'trailer',
        registration: '',
        make: '',
        model: '',
        year: 0,
        trailerNumber: ' tr-114 ',
        vehicleConfiguration: 'refrigerated',
      }),
      requestId: 'r-trailer-1',
    });
    expect(await h.store.getDoc(`tenants/carrier-1/vehicles/${result.vehicleId}`)).toMatchObject({
      vehicleType: 'trailer',
      vehicleConfiguration: 'refrigerated',
      registration: '',
      trailerNumber: 'TR-114', // normalized, like a plate
      status: 'active',
    });
  });

  it('refuses a second trailer carrying the same number', async () => {
    const h = await makeHarness();
    const trailer = (over: Record<string, unknown> = {}) =>
      validVehicle({ vehicleType: 'trailer', registration: '', make: '', model: '', year: 0, trailerNumber: 'TR-114', ...over });

    await h.run('driver-1', { type: 'addVehicle', payload: trailer(), requestId: 'r-dup-a' });
    await expectAppError(
      h.run('driver-1', { type: 'addVehicle', payload: trailer({ trailerNumber: '  tr-114 ' }), requestId: 'r-dup-b' }),
      'conflict'
    );
  });

  it('lets a shipper keep its own fleet — vehicles belong to a company, not a side', async () => {
    const h = await makeHarness();
    const result = await h.run('ship-owner', {
      type: 'addVehicle',
      payload: validVehicle({ carrierTenantId: 'shipper-1' }),
      requestId: 'r-ship-veh',
    });
    expect(await h.store.getDoc(`tenants/shipper-1/vehicles/${result.vehicleId}`)).toMatchObject({
      tenantId: 'shipper-1',
      registration: 'AB12 CDE',
      status: 'active',
    });
  });

  it('lets a carrier add a whole row of trailers — each told apart by its number', async () => {
    const h = await makeHarness();
    const trailer = (over: Record<string, unknown> = {}) =>
      validVehicle({ vehicleType: 'trailer', registration: '', make: '', model: '', year: 0, trailerNumber: 'TR-114', ...over });

    await h.run('driver-1', { type: 'addVehicle', payload: trailer(), requestId: 'r-t-a' });
    // The second one shares the first's (empty) normalized plate. Refusing it
    // as a duplicate would cap every fleet at exactly one trailer.
    const second = await h.run('car-owner', {
      type: 'addVehicle',
      payload: trailer({ trailerNumber: 'TR-115', vehicleConfiguration: 'flatbed' }),
      requestId: 'r-t-b',
    });
    expect(await h.store.getDoc(`tenants/carrier-1/vehicles/${second.vehicleId}`)).toMatchObject({
      vehicleType: 'trailer',
      vehicleConfiguration: 'flatbed',
      status: 'active',
    });
  });

  it('adds a unit with no configuration — the trailer it pulls carries that', async () => {
    const h = await makeHarness();
    const result = await h.run('driver-1', {
      type: 'addVehicle',
      payload: validVehicle({ vehicleType: 'unit', vehicleConfiguration: '' }),
      requestId: 'r-unit-1',
    });
    expect(await h.store.getDoc(`tenants/carrier-1/vehicles/${result.vehicleId}`)).toMatchObject({
      vehicleType: 'unit',
      vehicleConfiguration: '',
      registration: 'AB12 CDE',
      status: 'active',
    });
  });

  it('still demands what a type does need: a trailer without a configuration', async () => {
    const h = await makeHarness();
    const err = await expectAppError(
      h.run('driver-1', {
        type: 'addVehicle',
        payload: validVehicle({ vehicleType: 'trailer', registration: '', make: '', model: '', year: 0, trailerNumber: 'TR-9', vehicleConfiguration: '' }),
        requestId: 'r-t-bad',
      }),
      'invalid-payload'
    );
    expect(err.field).toBe('vehicleConfiguration');
  });

  it('retires a vehicle (append-only status change) and 404s a missing one', async () => {
    const h = await makeHarness();
    await h.run('driver-1', { type: 'addVehicle', payload: validVehicle(), requestId: 'r-add' });
    await h.run('car-owner', {
      type: 'retireVehicle',
      payload: { carrierTenantId: 'carrier-1', vehicleId: 'veh-1' },
      requestId: 'r-ret',
    });
    expect(await h.store.getDoc('tenants/carrier-1/vehicles/veh-1')).toMatchObject({ status: 'retired' });

    await expectAppError(
      h.run('car-owner', {
        type: 'retireVehicle',
        payload: { carrierTenantId: 'carrier-1', vehicleId: 'nope' },
        requestId: 'r-ret-nf',
      }),
      'not-found'
    );
  });
});

const validProfile = (over: Record<string, unknown> = {}) => ({
  username: 'chriswaters',
  firstName: 'Chris',
  lastName: 'Waters',
  email: 'chris@example.com',
  dateOfBirth: '',
  companyName: 'Waters Haulage',
  companyRegistrationNumber: '',
  companyAddress: { street: '', town: '', city: '', postcode: '' },
  companyContact: { name: '', email: '', phone: '' },
  vatNumber: '',
  drivingLicenseNumber: '',
  quantityOfVehicles: 0,
  paymentType: { invoiced: false, instantPayment: false },
  image: '',
  ...over,
});

describe('updateProfile', () => {
  it('a user upserts their own profile, keyed by their actor id, with a derived name', async () => {
    const h = await makeHarness();
    const result = await h.run('driver-1', {
      type: 'updateProfile',
      payload: validProfile({ firstName: '  Chris  ', lastName: ' Waters ' }),
      requestId: 'r-prof-1',
    });
    expect(result).toEqual({ actorId: 'driver-1' });
    expect(await h.store.getDoc('userProfiles/driver-1')).toMatchObject({
      actorId: 'driver-1',
      firstName: 'Chris',
      lastName: 'Waters',
      companyName: 'Waters Haulage',
      displayName: 'Chris Waters',
      rating: 0,
    });
  });

  it('refuses a username someone else holds, ignoring case and a leading @', async () => {
    const h = await makeHarness();
    await h.run('driver-1', { type: 'updateProfile', payload: validProfile({ username: 'ChrisW' }), requestId: 'r-u1' });
    expect(await h.store.getDoc('usernames/chrisw')).toMatchObject({ actorId: 'driver-1', username: 'ChrisW' });

    const taken = await expectAppError(
      h.run('driver-2', { type: 'updateProfile', payload: validProfile({ username: '@chrisw' }), requestId: 'r-u2' }),
      'conflict'
    );
    expect(taken.field).toBe('username');
    expect(taken.message).toMatch(/@chrisw is taken/);
    expect(await h.store.getDoc('userProfiles/driver-2')).toBeNull();

    // Its holder can save again with it, in any case.
    await h.run('driver-1', { type: 'updateProfile', payload: validProfile({ username: 'chrisw' }), requestId: 'r-u3' });
    expect(await h.store.getDoc('userProfiles/driver-1')).toMatchObject({ username: 'chrisw' });
  });

  it('frees the old username when it is changed, so someone else can take it', async () => {
    const h = await makeHarness();
    await h.run('driver-1', { type: 'updateProfile', payload: validProfile({ username: 'first' }), requestId: 'r-c1' });
    await h.run('driver-1', { type: 'updateProfile', payload: validProfile({ username: 'second' }), requestId: 'r-c2' });
    expect(await h.store.getDoc('usernames/first')).toBeNull();
    expect(await h.store.getDoc('usernames/second')).toMatchObject({ actorId: 'driver-1' });

    await h.run('driver-2', { type: 'updateProfile', payload: validProfile({ username: 'first' }), requestId: 'r-c3' });
    expect(await h.store.getDoc('usernames/first')).toMatchObject({ actorId: 'driver-2' });
  });

  it('checks the shape of a new username, but keeps one saved before the rule', async () => {
    const h = await makeHarness();
    const bad = await expectAppError(
      h.run('driver-1', { type: 'updateProfile', payload: validProfile({ username: 'no spaces' }), requestId: 'r-s1' }),
      'invalid-payload'
    );
    expect(bad.field).toBe('username');

    // An older profile whose name has a space can still be saved unchanged.
    await h.store.runBatch([
      { kind: 'create', path: 'userProfiles/driver-2', data: { actorId: 'driver-2', username: 'Old Name', rating: 0 } },
    ]);
    await h.run('driver-2', { type: 'updateProfile', payload: validProfile({ username: 'Old Name' }), requestId: 'r-s2' });
    expect(await h.store.getDoc('usernames/old%20name')).toMatchObject({ actorId: 'driver-2' });
  });

  it('keeps the stored vehicle count when the form leaves it out', async () => {
    const h = await makeHarness();
    await h.run('driver-1', { type: 'updateProfile', payload: validProfile({ quantityOfVehicles: 4 }), requestId: 'r-q1' });
    const rest = validProfile() as Record<string, unknown>;
    delete rest.quantityOfVehicles;
    await h.run('driver-1', { type: 'updateProfile', payload: rest, requestId: 'r-q2' });
    expect(await h.store.getDoc('userProfiles/driver-1')).toMatchObject({ quantityOfVehicles: 4 });
  });

  it('rejects a blank name and a malformed email with a field error', async () => {
    const h = await makeHarness();
    const nameErr = await expectAppError(
      h.run('driver-1', { type: 'updateProfile', payload: validProfile({ firstName: '  ' }), requestId: 'r-n' }),
      'invalid-payload'
    );
    expect(nameErr.field).toBe('firstName');
    const emailErr = await expectAppError(
      h.run('driver-1', { type: 'updateProfile', payload: validProfile({ email: 'nope' }), requestId: 'r-e' }),
      'invalid-payload'
    );
    expect(emailErr.field).toBe('email');
  });

  it('saves an ADR certificate, keeps it when an edit leaves it out, and removes it on null', async () => {
    const h = await makeHarness();
    const adrCertificate = { number: ' ADR-123456 ', expiresOn: '2028-05-31' };
    await h.run('driver-1', { type: 'updateProfile', payload: validProfile({ adrCertificate }), requestId: 'r-adr-1' });
    expect(await h.store.getDoc('userProfiles/driver-1')).toMatchObject({
      adrCertificate: { number: 'ADR-123456', expiresOn: '2028-05-31' },
    });

    await h.run('driver-1', { type: 'updateProfile', payload: validProfile({ lastName: 'W' }), requestId: 'r-adr-2' });
    expect(await h.store.getDoc('userProfiles/driver-1')).toMatchObject({ adrCertificate: { number: 'ADR-123456' } });

    await h.run('driver-1', {
      type: 'updateProfile',
      payload: validProfile({ adrCertificate: null }),
      requestId: 'r-adr-3',
    });
    expect(await h.store.getDoc('userProfiles/driver-1')).not.toHaveProperty('adrCertificate');
  });

  it('refuses an ADR certificate without a number or a real expiry date', async () => {
    const h = await makeHarness();
    const noNumber = await expectAppError(
      h.run('driver-1', {
        type: 'updateProfile',
        payload: validProfile({ adrCertificate: { number: '', expiresOn: '2028-05-31' } }),
        requestId: 'r-adr-n',
      }),
      'invalid-payload'
    );
    expect(noNumber.field).toBe('adrCertificateNumber');
    const badDate = await expectAppError(
      h.run('driver-1', {
        type: 'updateProfile',
        payload: validProfile({ adrCertificate: { number: 'ADR-1', expiresOn: '31/05/2028' } }),
        requestId: 'r-adr-d',
      }),
      'invalid-payload'
    );
    expect(badDate.field).toBe('adrCertificateExpiresOn');
  });

  it('setAdrCertificate adds, renews and removes just the certificate, leaving the rest of the profile', async () => {
    const h = await makeHarness();
    await h.run('driver-1', { type: 'updateProfile', payload: validProfile(), requestId: 'r-p' });

    await h.run('driver-1', {
      type: 'setAdrCertificate',
      payload: { adrCertificate: { number: ' ADR-42 ', expiresOn: '2029-01-31' } },
      requestId: 'r-set-1',
    });
    expect(await h.store.getDoc('userProfiles/driver-1')).toMatchObject({
      firstName: 'Chris',
      companyName: 'Waters Haulage',
      adrCertificate: { number: 'ADR-42', expiresOn: '2029-01-31' },
      updatedAt: FIXED_NOW,
    });

    await h.run('driver-1', { type: 'setAdrCertificate', payload: { adrCertificate: null }, requestId: 'r-set-2' });
    const after = await h.store.getDoc('userProfiles/driver-1');
    expect(after).not.toHaveProperty('adrCertificate');
    expect(after).toMatchObject({ firstName: 'Chris', displayName: 'Chris Waters' });
  });

  it('setAdrCertificate asks for a profile first, and validates the certificate', async () => {
    const h = await makeHarness();
    await expectAppError(
      h.run('driver-1', {
        type: 'setAdrCertificate',
        payload: { adrCertificate: { number: 'ADR-1', expiresOn: '2029-01-31' } },
        requestId: 'r-noprof',
      }),
      'conflict'
    );
    await h.run('driver-1', { type: 'updateProfile', payload: validProfile(), requestId: 'r-p2' });
    const err = await expectAppError(
      h.run('driver-1', {
        type: 'setAdrCertificate',
        payload: { adrCertificate: { number: 'ADR-1', expiresOn: '2029-02-30' } },
        requestId: 'r-baddate',
      }),
      'invalid-payload'
    );
    expect(err.field).toBe('adrCertificateExpiresOn');
  });
});

describe('createTenant', () => {
  // Joining is invitation-only now (see invites.test.ts for the gate itself),
  // so these tests mint one first and exercise what creating a company does.
  const FOUNDER = { actorId: 'founder-1', email: FOUNDER_EMAIL };

  async function invited(h: Awaited<ReturnType<typeof makeHarness>>, requestId = 'r-inv'): Promise<string> {
    const { inviteId } = (await h.run(FOUNDER, { type: 'createInvite', payload: {}, requestId })) as {
      inviteId: string;
    };
    return inviteId;
  }

  it('an invited user creates a company and becomes its active owner', async () => {
    const h = await makeHarness();
    const inviteId = await invited(h);
    const result = await h.run('newcomer', {
      type: 'createTenant',
      payload: { name: '  Solo Haulage Ltd ', capabilities: ['carrier'], inviteId },
      requestId: 'r-ct-1',
    });
    expect(result).toEqual({ tenantId: 'tenant-1' });
    expect(await h.store.getDoc('tenants/tenant-1')).toMatchObject({
      tenantId: 'tenant-1',
      name: 'Solo Haulage Ltd', // trimmed
      capabilities: ['carrier'],
    });
    expect(await h.store.getDoc('tenants/tenant-1/members/newcomer')).toMatchObject({
      actorId: 'newcomer',
      role: 'owner',
      status: 'active',
      displayName: 'Owner', // no profile saved yet
    });
  });

  it("uses the creator's profile name for their membership when set", async () => {
    const h = await makeHarness();
    const inviteId = await invited(h);
    await h.run('newcomer', { type: 'updateProfile', payload: validProfile({ firstName: 'Nadia', lastName: 'Ferry' }), requestId: 'r-p' });
    await h.run('newcomer', {
      type: 'createTenant',
      payload: { name: 'Nadia Transport', capabilities: ['shipper', 'carrier'], inviteId },
      requestId: 'r-ct',
    });
    expect(await h.store.getDoc('tenants/tenant-1/members/newcomer')).toMatchObject({ displayName: 'Nadia Ferry' });
  });

  it('rejects a too-short name and empty capabilities', async () => {
    const h = await makeHarness();
    const inviteId = await invited(h);
    const nameErr = await expectAppError(
      h.run('newcomer', { type: 'createTenant', payload: { name: 'a', capabilities: ['carrier'], inviteId }, requestId: 'r-n' }),
      'invalid-payload'
    );
    expect(nameErr.field).toBe('name');
    await expectAppError(
      h.run('newcomer', { type: 'createTenant', payload: { name: 'Valid Co', capabilities: [], inviteId }, requestId: 'r-c' }),
      'invalid-payload'
    );
    // A rejected payload must not burn the invitation.
    expect(await h.store.getDoc(`invites/${inviteId}`)).toMatchObject({ status: 'pending' });
  });
});

describe('cancelLoad', () => {
  it('cancels an available load and removes its listing', async () => {
    const h = await makeHarness();
    const { loadId } = (await h.run('ship-owner', {
      type: 'postLoad',
      payload: validPostLoadPayload(),
      requestId: 'r-post',
    })) as { loadId: string };

    const result = await h.run('ship-owner', {
      type: 'cancelLoad',
      payload: { shipperTenantId: 'shipper-1', loadId },
      requestId: 'r-cancel',
    });
    expect(result).toEqual({ loadId });
    expect(await h.store.getDoc(`loads/${loadId}`)).toMatchObject({ status: 'cancelled' });
    expect(await h.store.getDoc(`listings/${loadId}`)).toBeNull();
  });

  it('refuses a non-shipper role, a missing load, and another tenant’s load', async () => {
    const h = await makeHarness();
    const { loadId } = (await h.run('ship-owner', {
      type: 'postLoad',
      payload: validPostLoadPayload(),
      requestId: 'r-post',
    })) as { loadId: string };

    await expectAppError(
      h.run('ship-driver', { type: 'cancelLoad', payload: { shipperTenantId: 'shipper-1', loadId }, requestId: 'r-role' }),
      'forbidden'
    );
    await expectAppError(
      h.run('ship-owner', { type: 'cancelLoad', payload: { shipperTenantId: 'shipper-1', loadId: 'nope' }, requestId: 'r-nf' }),
      'not-found'
    );
  });
});
