import { describe, expect, it } from 'vitest';
import {
  MYBACKHAUL_LOGO_PNG_BASE64,
  companyLogoStoragePath,
  type GeoPoint,
} from '@mbh/domain';
import {
  InMemoryGeocoder,
  InMemoryMailer,
  InMemoryObjectStorage,
  InMemoryPlanCatalog,
  InMemoryVehicleRegistry,
  InMemoryRouteProvider,
} from '@mbh/provider-mocks';
import { runDrainOnce, type DrainDeps } from './drain.js';
import { makeHarness, validPostLoadPayload, type Harness } from './test-harness.js';

// Postcodes from validPostLoadPayload.
const ORIGIN_PC = 'M17 1WS';
const DEST_PC = 'EH6 6JJ';
const TRAFFORD: GeoPoint = { lat: 53.4673, lng: -2.2915 };
const LEITH: GeoPoint = { lat: 55.9758, lng: -3.1706 };

async function seedLoad(harness: Harness): Promise<void> {
  await harness.run('ship-owner', {
    type: 'postLoad',
    payload: validPostLoadPayload(),
    requestId: 'r-post-1',
  });
}

// One counter across drain runs, so a second run in the same test never
// reuses an id (a reused audit id would make the create fail).
let n = 0;

function drainDeps(
  harness: Harness,
  overrides: Partial<
    Pick<DrainDeps, 'geocoder' | 'routeProvider' | 'mailer' | 'objectStorage' | 'planCatalog' | 'vehicleRegistry' | 'fuelPrices' | 'subscriptions' | 'accounts'>
  > = {}
): DrainDeps {
  return {
    store: harness.store,
    geocoder:
      overrides.geocoder ??
      new InMemoryGeocoder({ [ORIGIN_PC]: TRAFFORD, [DEST_PC]: LEITH }),
    routeProvider: overrides.routeProvider ?? new InMemoryRouteProvider(),
    mailer: overrides.mailer ?? new InMemoryMailer(),
    objectStorage: overrides.objectStorage ?? new InMemoryObjectStorage(),
    planCatalog: overrides.planCatalog === undefined ? new InMemoryPlanCatalog() : overrides.planCatalog,
    vehicleRegistry: overrides.vehicleRegistry === undefined ? new InMemoryVehicleRegistry() : overrides.vehicleRegistry,
    fuelPrices: overrides.fuelPrices ?? null,
    subscriptions: overrides.subscriptions ?? null,
    accounts: overrides.accounts ?? null,
    now: () => '2026-08-01T10:00:00.000Z',
    // Distinct from the harness's ids so the system audit never collides.
    newId: (prefix: string) => `${prefix}-drain-${++n}`,
  };
}

describe('runDrainOnce — enrichLoadRoute', () => {
  it('geocodes + routes a posted load and records the outcome as a system action', async () => {
    const harness = await makeHarness();
    await seedLoad(harness);

    const summary = await runDrainOnce(drainDeps(harness));
    expect(summary).toMatchObject({ enriched: 1, failed: 0, retried: 0, skipped: 0 });

    const load = await harness.store.getDoc('loads/load-1');
    expect(load?.route).toMatchObject({
      origin: TRAFFORD,
      destination: LEITH,
      enrichedAt: '2026-08-01T10:00:00.000Z',
    });
    expect((load?.route as { distanceMeters: number }).distanceMeters).toBeGreaterThan(0);

    const task = await harness.store.getDoc('outbox/task-1');
    expect(task?.status).toBe('done');

    // The carrier listing mirrors the computed route.
    const listing = await harness.store.getDoc('listings/load-1');
    expect((listing?.route as { distanceMeters: number }).distanceMeters).toBeGreaterThan(0);
    // ...and the collection point, which is what plots it on a driver's map.
    expect(listing?.collectionPoint).toEqual((load?.route as { origin: unknown }).origin);

    const audits = await harness.store.query({
      collection: 'audit',
      filters: [{ field: 'source', op: '==', value: 'system' }],
    });
    expect(audits).toHaveLength(1);
    expect(audits[0]?.data).toMatchObject({ action: 'enrichLoadRoute', actorId: 'system', loadId: 'load-1' });
  });

  it('backfills the route onto a job accepted before enrichment finished (the accept-vs-drain race)', async () => {
    const harness = await makeHarness();
    await seedLoad(harness);

    // Accept immediately — before the drain has had a chance to run. This is
    // exactly the reported bug: acceptLoad only denormalizes load.route onto
    // the job if the load was ALREADY enriched by acceptance time, and
    // nothing else ever revisits the job — so without this backfill, a job
    // accepted inside the drain's ~1-minute window never shows a route.
    const { jobId } = (await harness.run('driver-1', {
      type: 'acceptLoad',
      payload: { carrierTenantId: 'carrier-1', loadId: 'load-1' },
      requestId: 'r-accept-race',
    })) as { jobId: string };
    expect(await harness.store.getDoc(`jobs/${jobId}`).then((j) => j?.route)).toBeUndefined();

    const summary = await runDrainOnce(drainDeps(harness));
    expect(summary).toMatchObject({ enriched: 1 });

    const job = await harness.store.getDoc(`jobs/${jobId}`);
    expect(job?.route).toMatchObject({ origin: TRAFFORD, destination: LEITH });
    expect((job?.route as { distanceMeters: number }).distanceMeters).toBeGreaterThan(0);
  });

  it('leaves an already-routed job alone (does not clobber it on a later re-enrichment)', async () => {
    const harness = await makeHarness();
    await seedLoad(harness);
    await runDrainOnce(drainDeps(harness)); // enriches the load before acceptance this time

    const { jobId } = (await harness.run('driver-1', {
      type: 'acceptLoad',
      payload: { carrierTenantId: 'carrier-1', loadId: 'load-1' },
      requestId: 'r-accept-normal',
    })) as { jobId: string };
    const jobBefore = await harness.store.getDoc(`jobs/${jobId}`);
    expect(jobBefore?.route).toBeDefined(); // denormalized at acceptance, as normal

    // Nothing left pending, so this run is a no-op — the job's route is
    // untouched (not that this scenario currently re-triggers enrichment,
    // but the backfill's own guard is the thing under test here).
    await runDrainOnce(drainDeps(harness));
    const jobAfter = await harness.store.getDoc(`jobs/${jobId}`);
    expect(jobAfter?.route).toEqual(jobBefore?.route);
  });

  it('is a no-op once the task is done (nothing left pending)', async () => {
    const harness = await makeHarness();
    await seedLoad(harness);
    await runDrainOnce(drainDeps(harness));

    const summary = await runDrainOnce(drainDeps(harness));
    expect(summary).toEqual({ reclaimed: 0, enriched: 0, invoiced: 0, notified: 0, closed: 0, priced: 0, checked: 0, changed: 0, erased: 0, retried: 0, failed: 0, skipped: 0, fuel: 'off' });
  });

  it('fails permanently when a postcode is unknown', async () => {
    const harness = await makeHarness();
    await seedLoad(harness);

    // Only the origin resolves; destination is unknown.
    const geocoder = new InMemoryGeocoder({ [ORIGIN_PC]: TRAFFORD });
    const summary = await runDrainOnce(drainDeps(harness, { geocoder }));
    expect(summary).toMatchObject({ failed: 1, enriched: 0 });

    const task = await harness.store.getDoc('outbox/task-1');
    expect(task?.status).toBe('failed');
    expect(task?.lastError).toBe('postcode not found');
    expect(await harness.store.getDoc('loads/load-1').then((l) => l?.route)).toBeUndefined();
  });

  it('retries a recoverable provider failure, then enriches on the next run', async () => {
    const harness = await makeHarness();
    await seedLoad(harness);

    const geocoder = new InMemoryGeocoder({ [ORIGIN_PC]: TRAFFORD, [DEST_PC]: LEITH }).failOnce();

    const first = await runDrainOnce(drainDeps(harness, { geocoder }));
    expect(first).toMatchObject({ retried: 1, enriched: 0 });
    const afterFirst = await harness.store.getDoc('outbox/task-1');
    expect(afterFirst?.status).toBe('pending');
    expect(afterFirst?.attempts).toBe(1);

    const second = await runDrainOnce(drainDeps(harness, { geocoder }));
    expect(second).toMatchObject({ enriched: 1 });
    expect(await harness.store.getDoc('outbox/task-1').then((t) => t?.status)).toBe('done');
  });

  it('reclaims a stale claimed task', async () => {
    const harness = await makeHarness();
    await seedLoad(harness);
    // Simulate a crashed run: claimed 10 minutes ago.
    await harness.store.runBatch([
      {
        kind: 'update',
        path: 'outbox/task-1',
        data: { status: 'claimed', claimedAt: '2026-08-01T09:50:00.000Z' },
      },
    ]);

    const summary = await runDrainOnce(drainDeps(harness)); // now = 10:00, 10 min later
    // Reclaimed to pending, then processed in the same run.
    expect(summary.reclaimed).toBe(1);
    expect(summary.enriched).toBe(1);
    expect(await harness.store.getDoc('outbox/task-1').then((t) => t?.status)).toBe('done');
  });
});

async function seedShipperBillingProfile(harness: Harness, overrides: Record<string, unknown> = {}): Promise<void> {
  await harness.store.runBatch([
    { kind: 'create', path: 'userProfiles/ship-owner', data: { actorId: 'ship-owner', email: 'billing@acme.test', ...overrides } },
  ]);
}

// Drives a fresh load all the way to 'delivered' for driver-1 — the trigger
// for the sendInvoiceEmail outbox task.
async function deliveredJob(
  harness: Harness,
  evidence: { photoRefs?: string[]; signatureRef?: string } = {}
): Promise<string> {
  const { loadId } = (await harness.run('ship-owner', {
    type: 'postLoad',
    payload: validPostLoadPayload(),
    requestId: `post-${Math.random()}`,
  })) as { loadId: string };
  const { jobId } = (await harness.run('driver-1', {
    type: 'acceptLoad',
    payload: { carrierTenantId: 'carrier-1', loadId },
    requestId: `accept-${Math.random()}`,
  })) as { jobId: string };
  await harness.run('driver-1', {
    type: 'collectJob',
    payload: { carrierTenantId: 'carrier-1', jobId },
    requestId: `c-${jobId}`,
  });
  await harness.run('driver-1', {
    type: 'startTransit',
    payload: { carrierTenantId: 'carrier-1', jobId },
    requestId: `t-${jobId}`,
  });
  await harness.run('driver-1', {
    type: 'deliverJob',
    payload: {
      carrierTenantId: 'carrier-1',
      jobId,
      photoRefs: evidence.photoRefs ?? ['storage://pod/photo-1.jpg'],
      signatureRef: evidence.signatureRef ?? 'storage://pod/sig-1.png',
      recipientName: 'J. Smith',
    },
    requestId: `deliver-${jobId}`,
  });
  return jobId;
}

// Accepting a load also queues the shipper's "load accepted" email. Tests
// about the invoice set it aside so their counts are the invoice's alone.
async function setAsideAcceptedNotices(harness: Harness): Promise<void> {
  const rows = await harness.store.query({
    collection: 'outbox',
    filters: [{ field: 'type', op: '==', value: 'notifyLoadAccepted' }],
  });
  await harness.store.runBatch(rows.map((row) => ({ kind: 'update' as const, path: row.path, data: { status: 'done' } })));
}

describe('runDrainOnce — sendInvoiceEmail', () => {
  it('sends the invoice once the job is delivered, and records the outcome', async () => {
    const harness = await makeHarness();
    await seedShipperBillingProfile(harness);
    const jobId = await deliveredJob(harness);

    const mailer = new InMemoryMailer();
    const summary = await runDrainOnce(drainDeps(harness, { mailer }));
    expect(summary).toMatchObject({ invoiced: 1, failed: 0, retried: 0 });

    expect(mailer.sent).toHaveLength(1);
    expect(mailer.sent[0]).toMatchObject({
      jobId,
      invoiceNumber: `INV-${jobId.toUpperCase()}`,
      carrierCompanyName: 'Waters Haulage',
      shipperCompanyName: 'Acme',
      recipientEmail: 'billing@acme.test',
      totalGbpPence: 68_000,
    });

    const events = await harness.store.query({ collection: `jobs/${jobId}/events` });
    expect(events.some((e) => e.data.type === 'job.invoiceSent')).toBe(true);

    const audits = await harness.store.query({
      collection: 'audit',
      filters: [{ field: 'action', op: '==', value: 'sendInvoiceEmail' }],
    });
    expect(audits).toHaveLength(1);
    expect(audits[0]?.data).toMatchObject({ jobId, actorId: 'system', source: 'system' });
  });

  it('letterheads the invoice with the MyBackHaul mark when the carrier has no logo', async () => {
    const harness = await makeHarness();
    await seedShipperBillingProfile(harness);
    await deliveredJob(harness);

    const mailer = new InMemoryMailer();
    await runDrainOnce(drainDeps(harness, { mailer }));

    const letterhead = mailer.sentAttachments[0]?.find((a) => a.cid === 'company-logo');
    expect(letterhead, 'every invoice should carry a letterhead').toBeDefined();
    expect(letterhead?.contentType).toBe('image/png');
    // The real mark, compiled into the bundle — not a placeholder.
    expect(letterhead?.content.equals(Buffer.from(MYBACKHAUL_LOGO_PNG_BASE64, 'base64'))).toBe(true);
  });

  it('letterheads the invoice with the carrier’s own logo once they have set one', async () => {
    const harness = await makeHarness();
    await seedShipperBillingProfile(harness);
    const logoRef = companyLogoStoragePath('carrier-1', 'req-logo', 'image/jpeg');
    await harness.run('car-owner', {
      type: 'setCompanyLogo',
      payload: { tenantId: 'carrier-1', logoRef, contentType: 'image/jpeg' },
      requestId: 'r-logo',
    });
    await deliveredJob(harness);

    const objectStorage = new InMemoryObjectStorage();
    await objectStorage.upload(logoRef, new Blob([Buffer.from('carrier-logo-bytes')]), 'image/jpeg');
    const mailer = new InMemoryMailer();
    await runDrainOnce(drainDeps(harness, { mailer, objectStorage }));

    const letterhead = mailer.sentAttachments[0]?.find((a) => a.cid === 'company-logo');
    expect(letterhead?.contentType).toBe('image/jpeg');
    expect(letterhead?.content.toString()).toBe('carrier-logo-bytes');
  });

  it('falls back to the mark when the carrier’s logo will not resolve, rather than failing the invoice', async () => {
    // A deleted object or a transient Storage error must not stop a company
    // being paid. Billing is not load-bearing on artwork.
    const harness = await makeHarness();
    await seedShipperBillingProfile(harness);
    await harness.run('car-owner', {
      type: 'setCompanyLogo',
      payload: {
        tenantId: 'carrier-1',
        logoRef: companyLogoStoragePath('carrier-1', 'gone', 'image/png'),
        contentType: 'image/png',
      },
      requestId: 'r-logo',
    });
    await deliveredJob(harness);

    const mailer = new InMemoryMailer();
    // Nothing uploaded at that ref — the download will throw.
    const summary = await runDrainOnce(drainDeps(harness, { mailer }));

    expect(summary).toMatchObject({ invoiced: 1, failed: 0 });
    const letterhead = mailer.sentAttachments[0]?.find((a) => a.cid === 'company-logo');
    expect(letterhead?.content.equals(Buffer.from(MYBACKHAUL_LOGO_PNG_BASE64, 'base64'))).toBe(true);
  });

  it('includes the carrier VAT number when the carrier owner has one on file', async () => {
    const harness = await makeHarness();
    await seedShipperBillingProfile(harness);
    await harness.store.runBatch([
      { kind: 'create', path: 'userProfiles/car-owner', data: { actorId: 'car-owner', vatNumber: 'GB123456789' } },
    ]);
    await deliveredJob(harness);

    const mailer = new InMemoryMailer();
    await runDrainOnce(drainDeps(harness, { mailer }));

    expect(mailer.sent[0]).toMatchObject({ carrierVatNumber: 'GB123456789' });
  });

  it('fails permanently when the shipper has no billing profile on file', async () => {
    const harness = await makeHarness();
    // No userProfiles/ship-owner seeded — nowhere to send the invoice.
    await deliveredJob(harness);
    await setAsideAcceptedNotices(harness);

    const mailer = new InMemoryMailer();
    const summary = await runDrainOnce(drainDeps(harness, { mailer }));
    expect(summary).toMatchObject({ invoiced: 0, failed: 1 });
    expect(mailer.sent).toHaveLength(0);

    const tasks = await harness.store.query({
      collection: 'outbox',
      filters: [{ field: 'type', op: '==', value: 'sendInvoiceEmail' }],
    });
    expect(tasks[0]?.data).toMatchObject({
      status: 'failed',
      lastError: 'no billing email on file for the shipper',
    });
  });

  it('retries a recoverable mailer failure, then sends on the next run', async () => {
    const harness = await makeHarness();
    await seedShipperBillingProfile(harness);
    await deliveredJob(harness);
    await setAsideAcceptedNotices(harness);

    const mailer = new InMemoryMailer().failOnce();
    const first = await runDrainOnce(drainDeps(harness, { mailer }));
    expect(first).toMatchObject({ retried: 1, invoiced: 0 });

    const second = await runDrainOnce(drainDeps(harness, { mailer }));
    expect(second).toMatchObject({ invoiced: 1 });
    expect(mailer.sent).toHaveLength(1);
  });

  it('attaches the signature (inline data URL) and resolvable photos, and includes recipientName', async () => {
    const harness = await makeHarness();
    await seedShipperBillingProfile(harness);
    const objectStorage = new InMemoryObjectStorage();
    const photoRef = 'pod/job-1/req-1/0.jpg';
    await objectStorage.upload(photoRef, new Blob([new Uint8Array([1, 2, 3])], { type: 'image/jpeg' }), 'image/jpeg');

    await deliveredJob(harness, { photoRefs: [photoRef], signatureRef: 'data:image/png;base64,c2ln' });

    const mailer = new InMemoryMailer();
    const summary = await runDrainOnce(drainDeps(harness, { mailer, objectStorage }));
    expect(summary).toMatchObject({ invoiced: 1, failed: 0 });

    expect(mailer.sent[0]).toMatchObject({ recipientName: 'J. Smith' });
    const attachments = mailer.sentAttachments[0]!;
    // The letterhead rides along on every invoice; these are the PoD images.
    const pod = attachments.filter((a) => a.cid !== 'company-logo');
    expect(pod).toHaveLength(2);
    expect(attachments.find((a) => a.filename === 'signature.png')).toMatchObject({
      contentType: 'image/png',
      cid: 'signature',
    });
    expect(attachments.find((a) => a.filename === 'delivery-photo-1.jpg')).toMatchObject({
      contentType: 'image/jpeg',
      cid: 'photo-1',
    });
  });

  it('still sends when a photo ref cannot be resolved (a legacy placeholder), keeping the signature', async () => {
    const harness = await makeHarness();
    await seedShipperBillingProfile(harness);
    const objectStorage = new InMemoryObjectStorage(); // nothing uploaded — every ref is unresolvable

    await deliveredJob(harness, {
      photoRefs: ['capture://legacy-name:1024'],
      signatureRef: 'data:image/png;base64,c2ln',
    });

    const mailer = new InMemoryMailer();
    const summary = await runDrainOnce(drainDeps(harness, { mailer, objectStorage }));
    expect(summary).toMatchObject({ invoiced: 1, failed: 0 });

    const attachments = mailer.sentAttachments[0]!;
    const pod = attachments.filter((a) => a.cid !== 'company-logo');
    expect(pod).toHaveLength(1);
    expect(pod[0]).toMatchObject({ filename: 'signature.png' });
  });
});

describe('runDrainOnce — sendTestInvoiceEmail previews the real letterhead', () => {
  it('uses the selected company’s name and logo, so the test shows what real invoices will look like', async () => {
    const harness = await makeHarness();
    await harness.store.runBatch([
      { kind: 'create', path: 'userProfiles/car-owner', data: { actorId: 'car-owner', email: 'founder@waters.test' } },
    ]);
    const logoRef = companyLogoStoragePath('carrier-1', 'req-logo', 'image/png');
    await harness.run('car-owner', {
      type: 'setCompanyLogo',
      payload: { tenantId: 'carrier-1', logoRef, contentType: 'image/png' },
      requestId: 'r-logo',
    });
    await harness.run('car-owner', {
      type: 'sendTestInvoiceEmail',
      payload: { tenantId: 'carrier-1' },
      requestId: 'r-test',
    });

    const objectStorage = new InMemoryObjectStorage();
    await objectStorage.upload(logoRef, new Blob([Buffer.from('waters-logo')]), 'image/png');
    const mailer = new InMemoryMailer();
    await runDrainOnce(drainDeps(harness, { mailer, objectStorage }));

    // The company's own name, not the 'Test Carrier Ltd' placeholder...
    expect(mailer.sent[0]).toMatchObject({ carrierCompanyName: 'Waters Haulage' });
    // ...and the company's own logo.
    const letterhead = mailer.sentAttachments[0]?.find((a) => a.cid === 'company-logo');
    expect(letterhead?.content.toString()).toBe('waters-logo');
  });
});

describe('runDrainOnce — closeJob', () => {
  it('closes the job and fulfills its load once delivered, recording the outcome', async () => {
    const harness = await makeHarness();
    await seedShipperBillingProfile(harness);
    const jobId = await deliveredJob(harness);
    const job = await harness.store.getDoc(`jobs/${jobId}`);
    const loadId = job?.loadId as string;

    const summary = await runDrainOnce(drainDeps(harness));
    expect(summary).toMatchObject({ closed: 1, failed: 0, retried: 0 });

    expect(await harness.store.getDoc(`jobs/${jobId}`)).toMatchObject({ status: 'closed' });
    expect(await harness.store.getDoc(`loads/${loadId}`)).toMatchObject({ status: 'fulfilled' });

    const events = await harness.store.query({ collection: `jobs/${jobId}/events` });
    expect(events.some((e) => e.data.type === 'job.closed')).toBe(true);

    const audits = await harness.store.query({
      collection: 'audit',
      filters: [{ field: 'action', op: '==', value: 'closeJob' }],
    });
    expect(audits).toHaveLength(1);
    expect(audits[0]?.data).toMatchObject({ jobId, loadId, actorId: 'system', source: 'system' });

    const tasks = await harness.store.query({
      collection: 'outbox',
      filters: [{ field: 'type', op: '==', value: 'closeJob' }],
    });
    expect(tasks[0]?.data).toMatchObject({ status: 'done' });
  });

  it('closes the job regardless of whether the invoice email succeeds', async () => {
    const harness = await makeHarness();
    // No billing profile seeded — sendInvoiceEmail fails permanently — but
    // closure is a separate task, unaffected by billing configuration.
    const jobId = await deliveredJob(harness);
    await setAsideAcceptedNotices(harness);

    const summary = await runDrainOnce(drainDeps(harness));
    expect(summary).toMatchObject({ closed: 1, invoiced: 0, failed: 1 });

    expect(await harness.store.getDoc(`jobs/${jobId}`)).toMatchObject({ status: 'closed' });
  });
});

async function acceptedJob(harness: Harness): Promise<string> {
  const { loadId } = (await harness.run('ship-owner', {
    type: 'postLoad',
    payload: validPostLoadPayload(),
    requestId: `post-${Math.random()}`,
  })) as { loadId: string };
  const { jobId } = (await harness.run('driver-1', {
    type: 'acceptLoad',
    payload: { carrierTenantId: 'carrier-1', loadId },
    requestId: `accept-${Math.random()}`,
  })) as { jobId: string };
  return jobId;
}

async function seedCarrierProfiles(harness: Harness, contact: Record<string, string> | null): Promise<void> {
  await harness.store.runBatch([
    {
      kind: 'create',
      path: 'userProfiles/car-owner',
      data: {
        actorId: 'car-owner',
        email: 'owner@waters.test',
        displayName: 'Carrier Owner',
        ...(contact !== null ? { companyContact: contact } : {}),
      },
    },
    { kind: 'create', path: 'userProfiles/driver-1', data: { actorId: 'driver-1', displayName: 'Chris Waters' } },
  ]);
}

async function acceptedNoticeTasks(harness: Harness) {
  return harness.store.query({
    collection: 'outbox',
    filters: [{ field: 'type', op: '==', value: 'notifyLoadAccepted' }],
  });
}

describe('runDrainOnce — notifyLoadAccepted', () => {
  it('emails the shipper the carrier\'s details once a load is accepted, and records it', async () => {
    const harness = await makeHarness();
    await seedShipperBillingProfile(harness);
    await seedCarrierProfiles(harness, { name: 'Dee Waters', phone: '07700 900123', email: 'office@waters.test' });
    const jobId = await acceptedJob(harness);

    const mailer = new InMemoryMailer();
    const summary = await runDrainOnce(drainDeps(harness, { mailer }));
    expect(summary).toMatchObject({ notified: 1, failed: 0 });

    expect(mailer.sentLoadAccepted).toEqual([
      {
        jobId,
        recipientEmail: 'billing@acme.test',
        shipperCompanyName: 'Acme',
        origin: { town: 'Trafford', postcode: 'M17 1WS' },
        destination: { town: 'Leith', postcode: 'EH6 6JJ' },
        pickupBy: '2026-08-02',
        deliverBy: '2026-08-03',
        priceGbpPence: 68_000,
        carrierCompanyName: 'Waters Haulage',
        contactName: 'Dee Waters',
        contactPhone: '07700 900123',
        contactEmail: 'office@waters.test',
        driverName: 'Chris Waters',
      },
    ]);
    expect(mailer.sent).toHaveLength(0); // no invoice: nothing delivered yet

    const [task] = await acceptedNoticeTasks(harness);
    expect(task?.data).toMatchObject({ status: 'done', tenantId: 'shipper-1', jobId });
    // Stamped on the job, so the shipper's load shows it went.
    expect(await harness.store.getDoc(`jobs/${jobId}`)).toMatchObject({
      carrierDetailsEmailedTo: 'billing@acme.test',
      carrierDetailsEmailedAt: '2026-08-01T10:00:00.000Z',
    });
    const audits = await harness.store.query({
      collection: 'audit',
      filters: [{ field: 'action', op: '==', value: 'notifyLoadAccepted' }],
    });
    expect(audits).toHaveLength(1);
    expect(audits[0]?.data).toMatchObject({ source: 'system', jobId, recipientEmail: 'billing@acme.test' });
  });

  it('falls back to the carrier owner\'s own name and email when no company contact is set', async () => {
    const harness = await makeHarness();
    await seedShipperBillingProfile(harness);
    await seedCarrierProfiles(harness, null);
    await acceptedJob(harness);

    const mailer = new InMemoryMailer();
    await runDrainOnce(drainDeps(harness, { mailer }));
    const notice = mailer.sentLoadAccepted[0];
    expect(notice).toMatchObject({ contactName: 'Carrier Owner', contactEmail: 'owner@waters.test' });
    expect(notice).not.toHaveProperty('contactPhone');
  });

  it('fails permanently when the shipper has no email on file', async () => {
    const harness = await makeHarness();
    await acceptedJob(harness);

    const mailer = new InMemoryMailer();
    const summary = await runDrainOnce(drainDeps(harness, { mailer }));
    expect(summary).toMatchObject({ notified: 0, failed: 1 });
    expect(mailer.sentLoadAccepted).toHaveLength(0);
    const [task] = await acceptedNoticeTasks(harness);
    expect(task?.data).toMatchObject({ status: 'failed', lastError: 'no email on file for the shipper' });
  });

  it('sends nothing when the load was handed back before the email went', async () => {
    const harness = await makeHarness();
    await seedShipperBillingProfile(harness);
    const jobId = await acceptedJob(harness);
    await harness.run('driver-1', {
      type: 'relistJob',
      payload: { carrierTenantId: 'carrier-1', jobId },
      requestId: 'r-relist',
    });

    const mailer = new InMemoryMailer();
    expect(await runDrainOnce(drainDeps(harness, { mailer }))).toMatchObject({ notified: 0, failed: 0 });
    expect(mailer.sentLoadAccepted).toHaveLength(0);
    const [task] = await acceptedNoticeTasks(harness);
    expect(task?.data).toMatchObject({ status: 'done' });
  });

  it('retries a recoverable mailer failure, then sends on the next run', async () => {
    const harness = await makeHarness();
    await seedShipperBillingProfile(harness);
    await acceptedJob(harness);

    const mailer = new InMemoryMailer().failOnce();
    expect(await runDrainOnce(drainDeps(harness, { mailer }))).toMatchObject({ retried: 1, notified: 0 });
    expect(await runDrainOnce(drainDeps(harness, { mailer }))).toMatchObject({ notified: 1 });
    expect(mailer.sentLoadAccepted).toHaveLength(1);
  });
});

describe('runDrainOnce — sendTestInvoiceEmail', () => {
  it('sends synthetic invoice content to the recipient captured on the task, and records the outcome', async () => {
    const harness = await makeHarness();
    await harness.store.runBatch([
      { kind: 'create', path: 'userProfiles/ship-owner', data: { actorId: 'ship-owner', email: 'founder@mybackhaul.test' } },
    ]);
    await harness.run('ship-owner', {
      type: 'sendTestInvoiceEmail',
      payload: { tenantId: 'shipper-1' },
      requestId: 'r-test-1',
    });

    const mailer = new InMemoryMailer();
    const summary = await runDrainOnce(drainDeps(harness, { mailer }));
    expect(summary).toMatchObject({ invoiced: 1, failed: 0, retried: 0 });

    expect(mailer.sent).toHaveLength(1);
    expect(mailer.sent[0]).toMatchObject({
      jobId: 'TEST',
      recipientEmail: 'founder@mybackhaul.test',
      // The selected company's real name — the test email previews what this
      // company's invoices look like, rather than a generic placeholder.
      carrierCompanyName: 'Acme',
      shipperCompanyName: 'Test Shipper Ltd',
    });
    expect(mailer.sent[0]?.invoiceNumber.startsWith('TEST-')).toBe(true);

    // The test email carries synthetic PoD images cid'd exactly like a real
    // delivery's, so it exercises invoiceHtml's inline-image rendering rather
    // than quietly skipping it — the whole point of this debug tool.
    const attachments = mailer.sentAttachments[0]!;
    // Letterheaded with the MyBackHaul mark, since this company has set no
    // logo — so this also exercises the fallback.
    expect(attachments.map((a) => a.cid)).toEqual(['company-logo', 'signature', 'photo-1']);
    for (const a of attachments) {
      // Real PNG bytes, not a placeholder string.
      expect(a.content.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    }

    const task = await harness.store.getDoc('outbox/task-1');
    expect(task?.status).toBe('done');

    // Two audit entries share the action name 'sendTestInvoiceEmail' by
    // design: one from the client dispatch that enqueued the task, one from
    // the drain completing it — distinguished by source, not action.
    const audits = await harness.store.query({
      collection: 'audit',
      filters: [
        { field: 'action', op: '==', value: 'sendTestInvoiceEmail' },
        { field: 'source', op: '==', value: 'system' },
      ],
    });
    expect(audits).toHaveLength(1);
    expect(audits[0]?.data).toMatchObject({ actorId: 'system', source: 'system', recipientEmail: 'founder@mybackhaul.test' });

    // No job exists for a test send, so there's no JobEvent to check —
    // just confirming the drain didn't try to write one.
    expect(await harness.store.getDoc('jobs/job-1')).toBeNull();
  });

  it('retries a recoverable mailer failure, then sends on the next run', async () => {
    const harness = await makeHarness();
    await harness.store.runBatch([
      { kind: 'create', path: 'userProfiles/ship-owner', data: { actorId: 'ship-owner', email: 'founder@mybackhaul.test' } },
    ]);
    await harness.run('ship-owner', {
      type: 'sendTestInvoiceEmail',
      payload: { tenantId: 'shipper-1' },
      requestId: 'r-test-2',
    });

    const mailer = new InMemoryMailer().failOnce();
    const first = await runDrainOnce(drainDeps(harness, { mailer }));
    expect(first).toMatchObject({ retried: 1, invoiced: 0 });

    const second = await runDrainOnce(drainDeps(harness, { mailer }));
    expect(second).toMatchObject({ invoiced: 1 });
    expect(mailer.sent).toHaveLength(1);
  });
});
