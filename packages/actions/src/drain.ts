import {
  buildInvoiceNumber,
  choosePlanLinks,
  linkedPriceProblem,
  PLAN_TIERS,
  normalizeTier,
  renewalTerms,
  canTransitionJob,
  canTransitionLoad,
  invoiceDueDate,
  MAX_OUTBOX_ATTEMPTS,
  MYBACKHAUL_LOGO_CONTENT_TYPE,
  MYBACKHAUL_LOGO_PNG_BASE64,
  type Address,
  type InvoiceData,
  type Job,
  type JobEvidence,
  type JobStatus,
  type LoadAcceptedNotice,
  type LoadRoute,
  type LoadStatus,
  type Member,
  type OutboxTask,
  type OutboxTaskType,
  type PlanPrices,
  type PricePlans,
  type DvlaVehicleCheck,
  type Vehicle,
  compactRegistration,
  vehicleNeedsDvlaCheck,
  type FuelIndex,
  type Load,
  isLoadVehicleSize,
  loadPriceFloor,
  METRES_PER_MILE,
  resolveFeatureFlags,
  shouldHoldForFuel,
  type PlanTier,
  type Tenant,
  type UserProfile,
} from '@mbh/domain';
import {
  auditDoc,
  billingConfigDoc,
  featureFlagsDoc,
  fuelIndexDoc,
  jobDoc,
  jobEventDoc,
  jobEvidenceCollection,
  jobsCollection,
  listingDoc,
  loadDoc,
  membersCollection,
  outboxCollection,
  planPricesDoc,
  linkImportDoc,
  pricePlansDoc,
  vehicleDoc,
  tenantDoc,
  userProfileDoc,
} from '@mbh/paths';
import type {
  DataStore,
  Geocoder,
  Mailer,
  MailAttachment,
  ObjectStorageReader,
  FuelPriceSource,
  PlanCatalog,
  RouteProvider,
  SubscriptionManager,
  AccountDirectory,
  VehicleRegistry,
} from '@mbh/provider-interfaces';
import { samplePhotoPng, sampleSignaturePng } from './sample-pod-images.js';
import { runFuelSync, type FuelSyncOutcome } from './fuel-sync.js';
import { readCarrierContact } from './carrier-contact.js';
import { processChangeSubscription } from './subscription-change.js';
import { processDeleteAccount } from './account-deletion-step.js';

// The scheduled drain's logic, pure of the vendor SDKs and the clock so it
// runs against the in-memory providers in CI and against Firestore + the real
// HTTP adapters in production — identical code. The function shell (functions/
// src/drain.ts) only injects the concrete providers.

export interface DrainDeps {
  store: DataStore;
  geocoder: Geocoder;
  routeProvider: RouteProvider;
  mailer: Mailer;
  objectStorage: ObjectStorageReader;
  // Stripe, for plan price changes. null until the server has a Stripe key:
  // a price change then fails with that reason instead of waiting forever.
  planCatalog: PlanCatalog | null;
  // DVLA's vehicle register. null until the server has the DVLA key: a check
  // then fails with that reason.
  vehicleRegistry: VehicleRegistry | null;
  // Fuel Finder, for the diesel price index behind the minimum load price.
  // null until the server has the Fuel Finder credentials: no index is kept.
  fuelPrices: FuelPriceSource | null;
  // Stripe, for an owner's Cancel subscription. null until the server has a
  // Stripe key: the request then fails with that reason.
  subscriptions: SubscriptionManager | null;
  // The sign-in accounts, to delete the login of someone who deleted their
  // account. null only in tests that have no use for it.
  accounts: AccountDirectory | null;
  now(): string; // ISO-8601 UTC
  newId(prefix: string): string;
}

export interface DrainSummary {
  reclaimed: number; // stale claims reset to pending
  enriched: number; // route recorded
  invoiced: number; // invoice email sent
  notified: number; // load-accepted email sent to the shipper
  closed: number; // job closed + its load freed for reuse
  priced: number; // plan price changed at Stripe
  checked: number; // vehicle checked with DVLA
  changed: number; // subscription cancelled (or kept) at Stripe
  erased: number; // a deleted account erased
  retried: number; // recoverable failure, left pending for the next run
  failed: number; // permanently gave up
  skipped: number; // lost the claim race / nothing to do
  fuel: FuelSyncOutcome; // what the fuel index refresh did this run
}

// Bound the work per invocation (the 1-minute schedule keeps draining) and the
// age past which a 'claimed' task is assumed abandoned by a crashed run.
const MAX_PER_RUN = 10;
const STALE_CLAIM_MS = 5 * 60 * 1000;

export async function runDrainOnce(deps: DrainDeps): Promise<DrainSummary> {
  const summary: DrainSummary = {
    reclaimed: 0,
    enriched: 0,
    invoiced: 0,
    notified: 0,
    closed: 0,
    priced: 0,
    checked: 0,
    changed: 0,
    erased: 0,
    retried: 0,
    failed: 0,
    skipped: 0,
    fuel: 'off',
  };

  summary.reclaimed = await reclaimStale(deps);

  const pending = await deps.store.query({
    collection: outboxCollection(),
    filters: [{ field: 'status', op: '==', value: 'pending' }],
    limit: MAX_PER_RUN,
  });

  for (const row of pending) {
    const outcome = await processTask(deps, row.path, row.data.type as OutboxTaskType);
    summary[outcome] += 1;
  }

  // After the queued work: one step of keeping the diesel index fresh.
  summary.fuel = await runFuelSync(deps);
  return summary;
}

// Self-heal: a run that crashed after claiming leaves a 'claimed' task; reset
// any whose claim has gone stale so it becomes eligible again.
async function reclaimStale(deps: DrainDeps): Promise<number> {
  const nowMs = Date.parse(deps.now());
  const claimed = await deps.store.query({
    collection: outboxCollection(),
    filters: [{ field: 'status', op: '==', value: 'claimed' }],
    limit: MAX_PER_RUN,
  });

  let reclaimed = 0;
  for (const row of claimed) {
    const claimedAt = typeof row.data.claimedAt === 'string' ? Date.parse(row.data.claimedAt) : 0;
    if (nowMs - claimedAt < STALE_CLAIM_MS) continue;
    const ok = await deps.store.runTransaction(async (tx) => {
      const t = await tx.get(row.path);
      if (t === null || t.status !== 'claimed') return false;
      tx.write({
        kind: 'update',
        path: row.path,
        data: { status: 'pending', lastError: 'reclaimed after stale claim' },
      });
      return true;
    });
    if (ok) reclaimed += 1;
  }
  return reclaimed;
}

export type ProcessOutcome =
  | 'enriched'
  | 'invoiced'
  | 'notified'
  | 'closed'
  | 'priced'
  | 'checked'
  | 'changed'
  | 'erased'
  | 'retried'
  | 'failed'
  | 'skipped';

function processTask(deps: DrainDeps, taskPath: string, type: OutboxTaskType): Promise<ProcessOutcome> {
  if (type === 'sendInvoiceEmail') return processSendInvoiceEmail(deps, taskPath);
  if (type === 'notifyLoadAccepted') return processNotifyLoadAccepted(deps, taskPath);
  if (type === 'sendTestInvoiceEmail') return processSendTestInvoiceEmail(deps, taskPath);
  if (type === 'closeJob') return processCloseJob(deps, taskPath);
  if (type === 'readPlanPrice') return processReadPlanPrice(deps, taskPath);
  if (type === 'importPlanLinks') return processImportPlanLinks(deps, taskPath);
  if (type === 'syncPlanPrice') return retireSyncPlanPrice(deps, taskPath);
  if (type === 'checkVehicle') return processCheckVehicle(deps, taskPath);
  if (type === 'changeSubscription') return processChangeSubscription(deps, taskPath);
  if (type === 'deleteAccount') return processDeleteAccount(deps, taskPath);
  return processEnrichLoadRoute(deps, taskPath);
}

async function processEnrichLoadRoute(deps: DrainDeps, taskPath: string): Promise<ProcessOutcome> {
  // Claim via CAS and read the load in the SAME transaction.
  const claim = await deps.store.runTransaction(async (tx) => {
    const task = (await tx.get(taskPath)) as (OutboxTask & Record<string, unknown>) | null;
    if (task === null || task.status !== 'pending') return null; // lost the race
    const load = task.loadId !== undefined ? await tx.get(loadDoc(task.loadId)) : null;
    tx.write({
      kind: 'update',
      path: taskPath,
      data: { status: 'claimed', claimedAt: deps.now(), attempts: task.attempts + 1 },
    });
    return { task, load };
  });

  if (claim === null) return 'skipped';
  const attempts = claim.task.attempts + 1;

  if (claim.load === null) {
    await settle(deps, taskPath, 'failed', 'load not found');
    return 'failed';
  }

  const origin = claim.load.origin as Address;
  const destination = claim.load.destination as Address;

  try {
    const [from, to] = await Promise.all([
      deps.geocoder.lookup(origin.postcode),
      deps.geocoder.lookup(destination.postcode),
    ]);
    if (from === null || to === null) {
      await settle(deps, taskPath, 'failed', 'postcode not found');
      return 'failed';
    }

    const route = await deps.routeProvider.drivingRoute(from, to);
    if (route === null) {
      await settle(deps, taskPath, 'failed', 'no driving route');
      return 'failed';
    }

    await recordEnrichment(deps, taskPath, claim.task.loadId as string, {
      origin: from,
      destination: to,
      distanceMeters: route.distanceMeters,
      durationSeconds: route.durationSeconds,
      enrichedAt: deps.now(),
    });
    return 'enriched';
  } catch (error) {
    const recoverable = (error as { recoverable?: boolean }).recoverable !== false;
    const message = error instanceof Error ? error.message : String(error);
    if (recoverable && attempts < MAX_OUTBOX_ATTEMPTS) {
      await settle(deps, taskPath, 'pending', message); // retried next run
      return 'retried';
    }
    await settle(deps, taskPath, 'failed', message);
    return 'failed';
  }
}

// Record the outcome as a system-sourced action: the route on the load, the
// task done, and a source:'system' audit entry — all in ONE transaction. No
// human can fabricate this outcome (all client writes are denied by rules).
async function recordEnrichment(
  deps: DrainDeps,
  taskPath: string,
  loadId: string,
  route: LoadRoute
): Promise<void> {
  await deps.store.runTransaction(async (tx) => {
    const task = await tx.get(taskPath);
    if (task === null || task.status !== 'claimed') return; // already settled elsewhere
    const listing = await tx.get(listingDoc(loadId));
    const hold = await fuelHoldFor(tx, loadId, route, deps.now());

    tx.write({
      kind: 'update',
      path: loadDoc(loadId),
      data: { route: { ...route }, ...(hold !== null ? { fuelHold: { ...hold.hold } } : {}) },
    });
    if (hold !== null) {
      // Clearly below its diesel cost on the server's own route: off the
      // board until the shipper posts it again at a fair price.
      if (listing !== null) tx.write({ kind: 'delete', path: listingDoc(loadId) });
      tx.write(
        systemAuditOp(deps, 'holdLoadBelowFuelCost', {
          loadId,
          priceGbpPence: hold.pricePence,
          minimumPence: hold.hold.minimumPence,
          distanceMiles: hold.hold.distanceMiles,
        })
      );
    } else if (listing !== null) {
      // Mirror the route onto the carrier listing if the load is still
      // available (the listing is gone once accepted — don't resurrect it).
      tx.write({
        kind: 'update',
        path: listingDoc(loadId),
        data: {
          route: { distanceMeters: route.distanceMeters, durationSeconds: route.durationSeconds },
          // The collection postcode's centre — what plots it on a driver's map.
          collectionPoint: { lat: route.origin.lat, lng: route.origin.lng },
        },
      });
    }
    // acceptLoad only denormalizes the route onto the Job if the load was
    // ALREADY enriched by acceptance time — a carrier accepting within the
    // same ~1-minute window as the drain's next run would otherwise get a
    // job that never shows a route on the map, since nothing else ever
    // revisits it. Backfill it here too, so the map always catches up once
    // enrichment lands, regardless of how the two raced.
    const jobs = await tx.query({
      collection: jobsCollection(),
      filters: [{ field: 'loadId', op: '==', value: loadId }],
    });
    for (const jobRow of jobs) {
      if (jobRow.data.route !== undefined) continue; // already has one
      tx.write({ kind: 'update', path: jobRow.path, data: { route: { ...route } } });
    }
    tx.write({ kind: 'update', path: taskPath, data: { status: 'done' } });
    tx.write(
      systemAuditOp(deps, 'enrichLoadRoute', {
        loadId,
        distanceMeters: route.distanceMeters,
        durationSeconds: route.durationSeconds,
      })
    );
  });
}

// The minimum-price backstop. The form and postLoad check the price against
// the distance the form worked out; this checks again on the server's own
// route, for anything that got past the form. Only an available load posted
// while the minimum is on, with one vehicle size, can be held. Reads only.
async function fuelHoldFor(
  tx: { get(path: string): Promise<Record<string, unknown> | null> },
  loadId: string,
  route: LoadRoute,
  now: string
): Promise<{ hold: { minimumPence: number; distanceMiles: number; heldAt: string }; pricePence: number } | null> {
  if (!resolveFeatureFlags(await tx.get(featureFlagsDoc())).fuelMinimum) return null;
  const load = (await tx.get(loadDoc(loadId))) as unknown as Load | null;
  if (load === null || load.status !== 'available' || load.fuelHold !== undefined) return null;
  const sizes = load.postingDetails?.vehicleSizes ?? [];
  const size = sizes.length === 1 ? sizes[0] : undefined;
  if (size === undefined || !isLoadVehicleSize(size)) return null;
  const index = (await tx.get(fuelIndexDoc())) as unknown as FuelIndex | null;
  if (index === null) return null;
  const floor = loadPriceFloor(index, {
    distanceMiles: route.distanceMeters / METRES_PER_MILE,
    vehicleSize: size,
    collectionPostcode: load.origin.postcode,
  });
  if (!shouldHoldForFuel(load.priceGbpPence, floor)) return null;
  return {
    hold: { minimumPence: floor.minimumPence, distanceMiles: Math.round(floor.distanceMiles), heldAt: now },
    pricePence: load.priceGbpPence,
  };
}

// Billing: sends the invoice email once a job's proof of delivery lands
// (enqueued atomically by deliverJob — see actions/deliver-job.ts).
async function processSendInvoiceEmail(deps: DrainDeps, taskPath: string): Promise<ProcessOutcome> {
  const claim = await deps.store.runTransaction(async (tx) => {
    const task = (await tx.get(taskPath)) as (OutboxTask & Record<string, unknown>) | null;
    if (task === null || task.status !== 'pending') return null; // lost the race
    const job = task.jobId !== undefined ? await tx.get(jobDoc(task.jobId)) : null;
    tx.write({
      kind: 'update',
      path: taskPath,
      data: { status: 'claimed', claimedAt: deps.now(), attempts: task.attempts + 1 },
    });
    return { task, job };
  });

  if (claim === null) return 'skipped';
  const attempts = claim.task.attempts + 1;

  if (claim.job === null) {
    await settle(deps, taskPath, 'failed', 'job not found');
    return 'failed';
  }

  const job = claim.job as unknown as Job;

  try {
    const evidence = await loadDeliveryEvidence(deps, job.jobId);
    const built = await buildInvoice(deps, job, evidence);
    if (built === null) {
      await settle(deps, taskPath, 'failed', 'no billing email on file for the shipper');
      return 'failed';
    }
    const { invoice } = built;

    const letterhead = await buildLetterhead(deps, built.carrierLogo);
    const attachments = [letterhead, ...(evidence !== null ? await buildAttachments(deps, evidence) : [])];
    await deps.mailer.sendInvoice(invoice, attachments);
    await recordInvoiceSent(deps, taskPath, job, invoice);
    return 'invoiced';
  } catch (error) {
    const recoverable = (error as { recoverable?: boolean }).recoverable !== false;
    const message = error instanceof Error ? error.message : String(error);
    if (recoverable && attempts < MAX_OUTBOX_ATTEMPTS) {
      await settle(deps, taskPath, 'pending', message); // retried next run
      return 'retried';
    }
    await settle(deps, taskPath, 'failed', message);
    return 'failed';
  }
}

// Tells the shipper a carrier has accepted its load: the carrier's company,
// its contact (the carrier owner's profile) and the driver. Sent to the
// shipper company's owner, the same address the invoice goes to.
async function processNotifyLoadAccepted(deps: DrainDeps, taskPath: string): Promise<ProcessOutcome> {
  const claim = await deps.store.runTransaction(async (tx) => {
    const task = (await tx.get(taskPath)) as (OutboxTask & Record<string, unknown>) | null;
    if (task === null || task.status !== 'pending') return null; // lost the race
    const job = task.jobId !== undefined ? await tx.get(jobDoc(task.jobId)) : null;
    tx.write({
      kind: 'update',
      path: taskPath,
      data: { status: 'claimed', claimedAt: deps.now(), attempts: task.attempts + 1 },
    });
    return { task, job };
  });

  if (claim === null) return 'skipped';
  const attempts = claim.task.attempts + 1;

  if (claim.job === null) {
    // The driver handed the load back before this went: nothing to tell.
    await deps.store.runTransaction(async (tx) => {
      const task = await tx.get(taskPath);
      if (task === null || task.status !== 'claimed') return;
      tx.write({ kind: 'update', path: taskPath, data: { status: 'done', lastError: 'job handed back before sending' } });
    });
    return 'skipped';
  }
  const job = claim.job as unknown as Job;

  try {
    const notice = await buildLoadAcceptedNotice(deps, job);
    if (notice === null) {
      await settle(deps, taskPath, 'failed', 'no email on file for the shipper');
      return 'failed';
    }
    await deps.mailer.sendLoadAccepted(notice);
    await deps.store.runTransaction(async (tx) => {
      const task = await tx.get(taskPath);
      if (task === null || task.status !== 'claimed') return; // already settled elsewhere
      // The job is gone if the driver handed the load back meanwhile.
      const current = await tx.get(jobDoc(job.jobId));
      tx.write({ kind: 'update', path: taskPath, data: { status: 'done' } });
      if (current !== null) {
        tx.write({
          kind: 'update',
          path: jobDoc(job.jobId),
          data: { carrierDetailsEmailedTo: notice.recipientEmail, carrierDetailsEmailedAt: deps.now() },
        });
      }
      tx.write(
        systemAuditOp(deps, 'notifyLoadAccepted', {
          jobId: job.jobId,
          loadId: job.loadId,
          recipientEmail: notice.recipientEmail,
        })
      );
    });
    return 'notified';
  } catch (error) {
    const recoverable = (error as { recoverable?: boolean }).recoverable !== false;
    const message = error instanceof Error ? error.message : String(error);
    if (recoverable && attempts < MAX_OUTBOX_ATTEMPTS) {
      await settle(deps, taskPath, 'pending', message); // retried next run
      return 'retried';
    }
    await settle(deps, taskPath, 'failed', message);
    return 'failed';
  }
}

async function buildLoadAcceptedNotice(deps: DrainDeps, job: Job): Promise<LoadAcceptedNotice | null> {
  const [shipperTenant, shipperOwner, load, carrier] = await Promise.all([
    deps.store.getDoc(tenantDoc(job.shipperTenantId)),
    resolveOwnerProfile(deps, job.shipperTenantId),
    deps.store.getDoc(loadDoc(job.loadId)),
    // Taken at acceptance; read afresh only for a job that predates that.
    job.carrierContact ??
      readCarrierContact(
        { get: (path) => deps.store.getDoc(path), query: (spec) => deps.store.query(spec) },
        job.carrierTenantId,
        job.driverActorId
      ),
  ]);

  const recipientEmail = shipperOwner?.email?.trim();
  if (recipientEmail === undefined || recipientEmail === '') return null;
  const pickupBy = (load as unknown as Load | null)?.pickupBy;
  const deliverBy = (load as unknown as Load | null)?.deliverBy;

  return {
    jobId: job.jobId,
    recipientEmail,
    shipperCompanyName: (shipperTenant as unknown as Tenant | null)?.name ?? 'Shipper',
    origin: { town: job.origin.town, postcode: job.origin.postcode },
    destination: { town: job.destination.town, postcode: job.destination.postcode },
    ...(pickupBy ? { pickupBy } : {}),
    ...(deliverBy ? { deliverBy } : {}),
    priceGbpPence: job.priceGbpPence,
    carrierCompanyName: carrier.companyName,
    ...(carrier.contactName ? { contactName: carrier.contactName } : {}),
    ...(carrier.phone ? { contactPhone: carrier.phone } : {}),
    ...(carrier.email ? { contactEmail: carrier.email } : {}),
    ...(carrier.driverName ? { driverName: carrier.driverName } : {}),
  };
}

// Closes the loop: once a job has been delivered, mark it fully wrapped up
// (Job: delivered -> closed) and free its load for reuse (Load: matched ->
// fulfilled). Enqueued atomically by deliverJob alongside sendInvoiceEmail,
// but processed independently — a bounced/misconfigured invoice email is a
// billing hiccup, not a reason to leave the job/load stuck open.
async function processCloseJob(deps: DrainDeps, taskPath: string): Promise<ProcessOutcome> {
  const claim = await deps.store.runTransaction(async (tx) => {
    const task = (await tx.get(taskPath)) as (OutboxTask & Record<string, unknown>) | null;
    if (task === null || task.status !== 'pending') return null; // lost the race
    const job = task.jobId !== undefined ? await tx.get(jobDoc(task.jobId)) : null;
    tx.write({
      kind: 'update',
      path: taskPath,
      data: { status: 'claimed', claimedAt: deps.now(), attempts: task.attempts + 1 },
    });
    return { task, job };
  });

  if (claim === null) return 'skipped';
  const attempts = claim.task.attempts + 1;

  if (claim.job === null) {
    await settle(deps, taskPath, 'failed', 'job not found');
    return 'failed';
  }

  const job = claim.job as unknown as Job;

  try {
    await recordJobClosed(deps, taskPath, job);
    return 'closed';
  } catch (error) {
    const recoverable = (error as { recoverable?: boolean }).recoverable !== false;
    const message = error instanceof Error ? error.message : String(error);
    if (recoverable && attempts < MAX_OUTBOX_ATTEMPTS) {
      await settle(deps, taskPath, 'pending', message); // retried next run
      return 'retried';
    }
    await settle(deps, taskPath, 'failed', message);
    return 'failed';
  }
}

// Debug tool: sends synthetic invoice content to the requesting actor's own
// profile email (captured on the task at enqueue time by
// sendTestInvoiceEmailHandler — never a client-supplied address at drain
// time either). Proves the SMTP config + HTML/PDF rendering pipeline end to
// end without a real delivered job. No JobEvent — there's no job to append
// one to — just the system audit entry.
async function processSendTestInvoiceEmail(deps: DrainDeps, taskPath: string): Promise<ProcessOutcome> {
  const claim = await deps.store.runTransaction(async (tx) => {
    const task = (await tx.get(taskPath)) as (OutboxTask & Record<string, unknown>) | null;
    if (task === null || task.status !== 'pending') return null; // lost the race
    tx.write({
      kind: 'update',
      path: taskPath,
      data: { status: 'claimed', claimedAt: deps.now(), attempts: task.attempts + 1 },
    });
    return { task };
  });

  if (claim === null) return 'skipped';
  const attempts = claim.task.attempts + 1;

  const recipientEmail = claim.task.recipientEmail as string | undefined;
  if (recipientEmail === undefined || recipientEmail === '') {
    await settle(deps, taskPath, 'failed', 'no recipient email on the task');
    return 'failed';
  }

  // The company the founder had selected when they pressed the button. Its
  // name and logo stand in for the carrier's, so the test email previews what
  // this company's real invoices will look like rather than a generic one —
  // which is the point of looking at it. Falls back to the placeholder name
  // and the MyBackHaul mark if the tenant has neither.
  const tenantId = claim.task.tenantId as string | undefined;
  const tenant =
    tenantId !== undefined && tenantId !== ''
      ? ((await deps.store.getDoc(tenantDoc(tenantId))) as unknown as Tenant | null)
      : null;
  const tenantLogoRef = tenant?.logoRef?.trim();
  const testLogo =
    tenantLogoRef !== undefined && tenantLogoRef !== ''
      ? { ref: tenantLogoRef, contentType: tenant?.logoContentType ?? 'image/png' }
      : null;

  const now = deps.now();
  const invoice: InvoiceData = {
    invoiceNumber: `TEST-${deps.newId('test').toUpperCase()}`,
    issuedAt: now,
    dueAt: invoiceDueDate(now),
    jobId: 'TEST',
    carrierCompanyName: tenant?.name ?? 'Test Carrier Ltd',
    shipperCompanyName: 'Test Shipper Ltd',
    recipientEmail,
    recipientName: 'Sample Recipient',
    lineItems: [{ description: 'Test invoice — MyBackHaul SMTP configuration check', amountGbpPence: 100 }],
    totalGbpPence: 100,
  };

  // Synthetic PoD images, cid'd exactly as buildAttachments() does for a real
  // delivery — so this debug tool actually renders the "Proof of delivery"
  // section rather than silently skipping it (which would make a passing
  // test email prove less about the pipeline than it appears to).
  const attachments: MailAttachment[] = [
    await buildLetterhead(deps, testLogo),
    { filename: 'signature.png', content: sampleSignaturePng(), contentType: 'image/png', cid: 'signature' },
    { filename: 'delivery-photo-1.png', content: samplePhotoPng(), contentType: 'image/png', cid: 'photo-1' },
  ];

  try {
    await deps.mailer.sendInvoice(invoice, attachments);
    await recordTestInvoiceSent(deps, taskPath, invoice);
    return 'invoiced';
  } catch (error) {
    const recoverable = (error as { recoverable?: boolean }).recoverable !== false;
    const message = error instanceof Error ? error.message : String(error);
    if (recoverable && attempts < MAX_OUTBOX_ATTEMPTS) {
      await settle(deps, taskPath, 'pending', message); // retried next run
      return 'retried';
    }
    await settle(deps, taskPath, 'failed', message);
    return 'failed';
  }
}

// Record the outcome as a system-sourced action: the task done and a
// source:'system' audit entry, in ONE transaction. No JobEvent — this isn't
// tied to a real Job.
async function recordTestInvoiceSent(deps: DrainDeps, taskPath: string, invoice: InvoiceData): Promise<void> {
  await deps.store.runTransaction(async (tx) => {
    const task = await tx.get(taskPath);
    if (task === null || task.status !== 'claimed') return; // already settled elsewhere
    tx.write({ kind: 'update', path: taskPath, data: { status: 'done' } });
    tx.write(
      systemAuditOp(deps, 'sendTestInvoiceEmail', {
        invoiceNumber: invoice.invoiceNumber,
        recipientEmail: invoice.recipientEmail,
      })
    );
  });
}

// The tenant's owner (falling back to a dispatcher) — invoicing and billing
// are company-level concerns, so this reads whoever is positioned to speak
// for the tenant rather than whichever member happened to post the load.
async function resolveOwnerProfile(deps: DrainDeps, tenantId: string): Promise<UserProfile | null> {
  const owners = await deps.store.query({
    collection: membersCollection(tenantId),
    filters: [
      { field: 'role', op: '==', value: 'owner' },
      { field: 'status', op: '==', value: 'active' },
    ],
    limit: 1,
  });
  let member = owners[0];
  if (member === undefined) {
    const dispatchers = await deps.store.query({
      collection: membersCollection(tenantId),
      filters: [
        { field: 'role', op: '==', value: 'dispatcher' },
        { field: 'status', op: '==', value: 'active' },
      ],
      limit: 1,
    });
    member = dispatchers[0];
  }
  if (member === undefined) return null;

  const actorId = (member.data as unknown as Member).actorId;
  const profile = await deps.store.getDoc(userProfileDoc(actorId));
  return profile === null ? null : (profile as unknown as UserProfile);
}

// The PoD evidence recorded atomically by deliverJob — null only for jobs
// that somehow reached 'delivered' without one (shouldn't happen; deliverJob
// always writes evidence + status in the same batch).
async function loadDeliveryEvidence(deps: DrainDeps, jobId: string): Promise<JobEvidence | null> {
  const rows = await deps.store.query({
    collection: jobEvidenceCollection(jobId),
    filters: [{ field: 'kind', op: '==', value: 'delivery' }],
    limit: 1,
  });
  return rows[0] === undefined ? null : (rows[0].data as unknown as JobEvidence);
}

// A signature is captured as an inline base64 data URL (see SignaturePad.tsx)
// — decode it directly, no Storage round-trip. Falls back to a real Storage
// download if it's ever not a data URL (e.g. a future migration), so this
// stays correct rather than silently dropping the attachment.
function decodeDataUrl(value: string): { content: Buffer; contentType: string } | null {
  const match = /^data:([^;]+);base64,(.+)$/s.exec(value);
  if (match === null) return null;
  // Two capturing groups in the pattern above guarantee both are present
  // whenever match is non-null — noUncheckedIndexedAccess can't see that.
  return { content: Buffer.from(match[2]!, 'base64'), contentType: match[1]! };
}

// Best-effort: a photo/signature that fails to resolve (a legacy placeholder
// ref, a transient Storage error) is silently skipped, never fails the whole
// invoice send — billing is additive, not load-bearing on evidence bytes.
// Each resolved image gets a `cid` — invoiceHtml() embeds them directly in
// the email body (the "Proof of delivery" section) using these exact ids;
// 'signature' and 'photo-N' are a contract between here and invoiceHtml().
async function buildAttachments(deps: DrainDeps, evidence: JobEvidence): Promise<MailAttachment[]> {
  const attachments: MailAttachment[] = [];

  if (evidence.signatureRef !== undefined && evidence.signatureRef !== '') {
    const inline = decodeDataUrl(evidence.signatureRef);
    if (inline !== null) {
      attachments.push({
        filename: 'signature.png',
        content: inline.content,
        contentType: inline.contentType,
        cid: 'signature',
      });
    } else {
      try {
        const content = await deps.objectStorage.download(evidence.signatureRef);
        attachments.push({ filename: 'signature.png', content, contentType: 'image/png', cid: 'signature' });
      } catch {
        // unresolvable — skip
      }
    }
  }

  for (const [index, ref] of evidence.photoRefs.entries()) {
    try {
      const content = await deps.objectStorage.download(ref);
      attachments.push({
        filename: `delivery-photo-${index + 1}.jpg`,
        content,
        contentType: 'image/jpeg',
        cid: `photo-${index + 1}`,
      });
    } catch {
      // legacy/unresolvable ref — skip
    }
  }

  return attachments;
}

// Builds the invoice from the job + the two tenants' own records. Returns
// null when there's no billing email to send to at all (a hard failure —
// nothing else here is worth failing the whole invoice over, so the VAT
// number and company names all degrade gracefully instead).
interface BuiltInvoice {
  invoice: InvoiceData;
  // The carrier's own logo, if they have set one — resolved to bytes later,
  // by buildLetterhead. Read here because the carrier tenant is already
  // being fetched for its name.
  carrierLogo: { ref: string; contentType: string } | null;
}

async function buildInvoice(deps: DrainDeps, job: Job, evidence: JobEvidence | null): Promise<BuiltInvoice | null> {
  const [shipperTenant, carrierTenant, shipperOwnerProfile, carrierOwnerProfile] = await Promise.all([
    deps.store.getDoc(tenantDoc(job.shipperTenantId)),
    deps.store.getDoc(tenantDoc(job.carrierTenantId)),
    resolveOwnerProfile(deps, job.shipperTenantId),
    resolveOwnerProfile(deps, job.carrierTenantId),
  ]);

  const recipientEmail = shipperOwnerProfile?.email?.trim();
  if (recipientEmail === undefined || recipientEmail === '') return null;

  const shipperCompanyName = (shipperTenant as unknown as Tenant | null)?.name ?? 'Shipper';
  const carrierCompanyName = (carrierTenant as unknown as Tenant | null)?.name ?? 'Carrier';
  const carrierVatNumber = carrierOwnerProfile?.vatNumber?.trim();
  const recipientName = evidence?.recipientName?.trim();

  const now = deps.now();
  const originLabel = `${job.origin.town}, ${job.origin.postcode}`;
  const destinationLabel = `${job.destination.town}, ${job.destination.postcode}`;

  // The invoice is issued BY the carrier, so the letterhead is theirs.
  const carrier = carrierTenant as unknown as Tenant | null;
  const logoRef = carrier?.logoRef?.trim();
  const carrierLogo =
    logoRef !== undefined && logoRef !== ''
      ? { ref: logoRef, contentType: carrier?.logoContentType ?? 'image/png' }
      : null;

  return {
    invoice: {
      invoiceNumber: buildInvoiceNumber(job.jobId),
      issuedAt: now,
      dueAt: invoiceDueDate(now),
      jobId: job.jobId,
      carrierCompanyName,
      ...(carrierVatNumber ? { carrierVatNumber } : {}),
      shipperCompanyName,
      recipientEmail,
      ...(recipientName ? { recipientName } : {}),
      lineItems: [{ description: `Haulage: ${originLabel} → ${destinationLabel}`, amountGbpPence: job.priceGbpPence }],
      totalGbpPence: job.priceGbpPence,
    },
    carrierLogo,
  };
}

// Every invoice gets a letterhead. A company that has set its own logo gets
// that; everyone else gets the MyBackHaul mark, which is compiled into the
// bundle rather than fetched, so it cannot be the thing that fails.
//
// A logo that will not resolve (a deleted object, a transient Storage error)
// falls back too rather than failing the send — same principle as the PoD
// images: billing is not load-bearing on artwork.
export const LETTERHEAD_CID = 'company-logo';

async function buildLetterhead(
  deps: DrainDeps,
  logo: { ref: string; contentType: string } | null
): Promise<MailAttachment> {
  if (logo !== null) {
    try {
      const content = await deps.objectStorage.download(logo.ref);
      return {
        filename: logo.contentType === 'image/jpeg' ? 'company-logo.jpg' : 'company-logo.png',
        content,
        contentType: logo.contentType,
        cid: LETTERHEAD_CID,
      };
    } catch {
      // unresolvable — fall through to the mark below
    }
  }

  return {
    filename: 'mybackhaul.png',
    content: Buffer.from(MYBACKHAUL_LOGO_PNG_BASE64, 'base64'),
    contentType: MYBACKHAUL_LOGO_CONTENT_TYPE,
    cid: LETTERHEAD_CID,
  };
}

// Record the outcome as a system-sourced action: an append-only job event
// (the audit trail a shipper/carrier dispute would need), the task done, and
// a source:'system' audit entry — all in ONE transaction.
async function recordInvoiceSent(deps: DrainDeps, taskPath: string, job: Job, invoice: InvoiceData): Promise<void> {
  await deps.store.runTransaction(async (tx) => {
    const task = await tx.get(taskPath);
    if (task === null || task.status !== 'claimed') return; // already settled elsewhere
    const eventId = deps.newId('evt');
    tx.write({
      kind: 'create',
      path: jobEventDoc(job.jobId, eventId),
      data: {
        eventId,
        jobId: job.jobId,
        type: 'job.invoiceSent',
        at: deps.now(),
        actorId: 'system',
        source: 'system',
        detail: {
          invoiceNumber: invoice.invoiceNumber,
          recipientEmail: invoice.recipientEmail,
          totalGbpPence: invoice.totalGbpPence,
        },
      },
    });
    tx.write({ kind: 'update', path: taskPath, data: { status: 'done' } });
    tx.write(
      systemAuditOp(deps, 'sendInvoiceEmail', {
        jobId: job.jobId,
        invoiceNumber: invoice.invoiceNumber,
        recipientEmail: invoice.recipientEmail,
      })
    );
  });
}

// Record the outcome as a system-sourced action: the job closed and its load
// fulfilled (only if that transition is still legal — a replay from a
// stale-claim reclaim finds the job already 'closed' and simply leaves it
// alone, so this is safe to re-run), the task done, an append-only job
// event, and a system audit entry — all in ONE transaction.
async function recordJobClosed(deps: DrainDeps, taskPath: string, job: Job): Promise<void> {
  await deps.store.runTransaction(async (tx) => {
    const task = await tx.get(taskPath);
    if (task === null || task.status !== 'claimed') return; // already settled elsewhere
    tx.write({ kind: 'update', path: taskPath, data: { status: 'done' } });

    const currentJob = await tx.get(jobDoc(job.jobId));
    if (currentJob === null || !canTransitionJob(currentJob.status as JobStatus, 'closed')) return;
    tx.write({ kind: 'update', path: jobDoc(job.jobId), data: { status: 'closed' } });

    const eventId = deps.newId('evt');
    tx.write({
      kind: 'create',
      path: jobEventDoc(job.jobId, eventId),
      data: {
        eventId,
        jobId: job.jobId,
        type: 'job.closed',
        at: deps.now(),
        actorId: 'system',
        source: 'system',
        detail: { loadId: job.loadId },
      },
    });

    const currentLoad = await tx.get(loadDoc(job.loadId));
    if (currentLoad !== null && canTransitionLoad(currentLoad.status as LoadStatus, 'fulfilled')) {
      tx.write({ kind: 'update', path: loadDoc(job.loadId), data: { status: 'fulfilled' } });
    }

    tx.write(systemAuditOp(deps, 'closeJob', { jobId: job.jobId, loadId: job.loadId }));
  });
}

// What a plan's payment link sells, read from Stripe (StripePlanCatalog) and
// recorded as the plan's price: on the billing settings, which shippers and
// drivers see, and on its price check, which the back office shows. Prices
// are set in Stripe only; this only looks.
async function processReadPlanPrice(deps: DrainDeps, taskPath: string): Promise<ProcessOutcome> {
  const claim = await deps.store.runTransaction(async (tx) => {
    const task = (await tx.get(taskPath)) as (OutboxTask & Record<string, unknown>) | null;
    if (task === null || task.status !== 'pending') return null; // lost the race
    tx.write({
      kind: 'update',
      path: taskPath,
      data: { status: 'claimed', claimedAt: deps.now(), attempts: task.attempts + 1 },
    });
    return { task };
  });

  if (claim === null) return 'skipped';
  const attempts = claim.task.attempts + 1;
  const tier = normalizeTier(claim.task.tier);
  const link = claim.task.link;

  if (tier === null || link === undefined || link === '') {
    await settle(deps, taskPath, 'failed', 'no plan or link on the task');
    return 'failed';
  }
  if (deps.planCatalog === null) {
    await settle(
      deps,
      taskPath,
      'failed',
      'The server has no Stripe key yet (STRIPE_SECRET_KEY), so it cannot read prices from Stripe. See docs/runbooks/billing.md.'
    );
    return 'failed';
  }

  try {
    const price = await deps.planCatalog.priceForPaymentLink(link);
    const problem = linkedPriceProblem(tier, price);
    if (problem !== null) {
      await settle(deps, taskPath, 'failed', problem);
      return 'failed';
    }
    // Beside the pay button on Stripe's page: that it renews, and how to stop it.
    const terms = renewalTerms(price);
    if (terms !== '') await deps.planCatalog.showRenewalTerms(link, terms);
    await recordPlanPriceRead(deps, taskPath, tier, link, price.pence, price.priceId);
    return 'priced';
  } catch (error) {
    const recoverable = (error as { recoverable?: boolean }).recoverable !== false;
    const message = error instanceof Error ? error.message : String(error);
    if (recoverable && attempts < MAX_OUTBOX_ATTEMPTS) {
      await settle(deps, taskPath, 'pending', message); // retried next run
      return 'retried';
    }
    await settle(deps, taskPath, 'failed', message);
    return 'failed';
  }
}

async function recordPlanPriceRead(
  deps: DrainDeps,
  taskPath: string,
  tier: PlanTier,
  link: string,
  pence: number,
  priceId: string
): Promise<void> {
  await deps.store.runTransaction(async (tx) => {
    const task = await tx.get(taskPath);
    if (task === null || task.status !== 'claimed') return; // already settled elsewhere
    const config = (await tx.get(billingConfigDoc())) as {
      paymentLinks?: Record<string, string>;
      monthlyPricePence?: Record<string, number>;
    } | null;
    const prices = ((await tx.get(planPricesDoc())) as PlanPrices | null) ?? {};
    const pricePlans = ((await tx.get(pricePlansDoc())) as PricePlans | null) ?? {};

    // Only if the link is still the plan's: one swapped for another meanwhile
    // has its own read queued, and this answer is about the old one.
    const current = config?.paymentLinks?.[tier] === link && prices[tier]?.link === link;
    if (current) {
      // Remember the price as this plan's for good, so a subscription to it
      // names the plan even though the price carries no tag.
      if (pricePlans[priceId] !== tier) {
        tx.write({ kind: 'set', path: pricePlansDoc(), data: { ...pricePlans, [priceId]: tier } });
      }
      tx.write({
        kind: 'update',
        path: billingConfigDoc(),
        data: { monthlyPricePence: { ...(config?.monthlyPricePence ?? {}), [tier]: pence } },
      });
      tx.write({
        kind: 'set',
        path: planPricesDoc(),
        data: {
          ...prices,
          [tier]: {
            link,
            status: 'done',
            requestedAt: prices[tier]?.requestedAt ?? deps.now(),
            finishedAt: deps.now(),
            pence,
            priceId,
          },
        },
      });
    }
    tx.write({ kind: 'update', path: taskPath, data: { status: 'done' } });
    tx.write(systemAuditOp(deps, 'readPlanPrice', { tier, pence, priceId, ...(current ? {} : { superseded: true }) }));
  });
}

// "Fill links from Stripe": every live payment link in the account, and for
// each plan the one that can be its link (choosePlanLinks), filled in with
// its price, in one transaction. Plans with no usable link keep theirs.
async function processImportPlanLinks(deps: DrainDeps, taskPath: string): Promise<ProcessOutcome> {
  const claim = await deps.store.runTransaction(async (tx) => {
    const task = (await tx.get(taskPath)) as OutboxTask | null;
    if (task === null || task.status !== 'pending') return null;
    tx.write({ kind: 'update', path: taskPath, data: { status: 'claimed', claimedAt: deps.now(), attempts: task.attempts + 1 } });
    return { task };
  });
  if (claim === null) return 'skipped';
  const attempts = claim.task.attempts + 1;

  if (deps.planCatalog === null) {
    await settle(
      deps,
      taskPath,
      'failed',
      'The server has no Stripe key yet (STRIPE_SECRET_KEY), so it cannot look up your links. See docs/runbooks/billing.md.'
    );
    return 'failed';
  }

  let chosen: ReturnType<typeof choosePlanLinks>;
  try {
    chosen = choosePlanLinks(await deps.planCatalog.planLinks());
    // Beside the pay button on Stripe's page: that it renews, and how to stop it.
    for (const tier of PLAN_TIERS) {
      const pick = chosen[tier];
      const terms = pick !== undefined ? renewalTerms(pick.price) : '';
      if (pick !== undefined && terms !== '') await deps.planCatalog.showRenewalTerms(pick.url, terms);
    }
  } catch (error) {
    const recoverable = (error as { recoverable?: boolean }).recoverable !== false;
    const message = error instanceof Error ? error.message : String(error);
    if (recoverable && attempts < MAX_OUTBOX_ATTEMPTS) {
      await settle(deps, taskPath, 'pending', message);
      return 'retried';
    }
    await settle(deps, taskPath, 'failed', message);
    return 'failed';
  }

  const found = PLAN_TIERS.filter((t) => chosen[t] !== undefined);
  const missing = PLAN_TIERS.filter((t) => chosen[t] === undefined);
  await deps.store.runTransaction(async (tx) => {
    const task = await tx.get(taskPath);
    if (task === null || task.status !== 'claimed') return;
    const config = (await tx.get(billingConfigDoc())) as Record<string, unknown> | null;
    const prices = ((await tx.get(planPricesDoc())) as PlanPrices | null) ?? {};
    const lookup = await tx.get(linkImportDoc());
    const pricePlans = ((await tx.get(pricePlansDoc())) as PricePlans | null) ?? {};
    const nextPricePlans: PricePlans = { ...pricePlans };
    const paymentLinks = { ...((config?.paymentLinks as Record<string, string> | undefined) ?? {}) };
    const monthlyPricePence = { ...((config?.monthlyPricePence as Record<string, number> | undefined) ?? {}) };
    const nextPrices: PlanPrices = { ...prices };
    for (const tier of found) {
      const pick = chosen[tier];
      if (pick === undefined) continue;
      paymentLinks[tier] = pick.url;
      monthlyPricePence[tier] = pick.price.pence;
      nextPricePlans[pick.price.priceId] = tier;
      nextPrices[tier] = {
        link: pick.url,
        status: 'done',
        requestedAt: deps.now(),
        finishedAt: deps.now(),
        pence: pick.price.pence,
        priceId: pick.price.priceId,
      };
    }
    tx.write({
      kind: 'set',
      path: billingConfigDoc(),
      data: {
        enforced: false,
        portalUrl: '',
        ...(config ?? {}),
        paymentLinks,
        monthlyPricePence,
        updatedAt: deps.now(),
      },
    });
    tx.write({ kind: 'set', path: planPricesDoc(), data: { ...nextPrices } as Record<string, unknown> });
    tx.write({ kind: 'set', path: pricePlansDoc(), data: { ...nextPricePlans } });
    tx.write({
      kind: 'set',
      path: linkImportDoc(),
      data: {
        status: 'done',
        requestedAt: (lookup?.requestedAt as string | undefined) ?? deps.now(),
        finishedAt: deps.now(),
        found,
        missing,
      },
    });
    tx.write({ kind: 'update', path: taskPath, data: { status: 'done' } });
    tx.write(systemAuditOp(deps, 'importPlanLinks', { found, missing }));
  });
  return 'priced';
}

// A price change queued before prices moved to Stripe only. It is not made:
// closed as failed, saying why, so it shows in Activity rather than vanishing.
async function retireSyncPlanPrice(deps: DrainDeps, taskPath: string): Promise<ProcessOutcome> {
  const claimed = await deps.store.runTransaction(async (tx) => {
    const task = (await tx.get(taskPath)) as OutboxTask | null;
    if (task === null || task.status !== 'pending') return false;
    tx.write({ kind: 'update', path: taskPath, data: { status: 'claimed', claimedAt: deps.now(), attempts: task.attempts + 1 } });
    return true;
  });
  if (!claimed) return 'skipped';
  await settle(deps, taskPath, 'failed', 'Prices are changed in Stripe now, not from the app, so this change was not made.');
  return 'failed';
}

// A vehicle checked against DVLA's register (queued by addVehicle,
// recheckVehicle or checkAllVehicles). The answer is stored on the vehicle;
// the warnings are worked out from it when shown (vehicleCheckIssues).
async function processCheckVehicle(deps: DrainDeps, taskPath: string): Promise<ProcessOutcome> {
  const claim = await deps.store.runTransaction(async (tx) => {
    const task = (await tx.get(taskPath)) as (OutboxTask & Record<string, unknown>) | null;
    if (task === null || task.status !== 'pending') return null; // lost the race
    const vehicle =
      task.vehicleId !== undefined ? ((await tx.get(vehicleDoc(task.tenantId, task.vehicleId))) as Vehicle | null) : null;
    tx.write({
      kind: 'update',
      path: taskPath,
      data: { status: 'claimed', claimedAt: deps.now(), attempts: task.attempts + 1 },
    });
    return { task, vehicle };
  });

  if (claim === null) return 'skipped';
  const attempts = claim.task.attempts + 1;
  const { vehicle } = claim;

  // Retired or gone since it was queued, or never checkable: nothing to ask.
  if (vehicle === null || !vehicleNeedsDvlaCheck(vehicle)) {
    await deps.store.runTransaction(async (tx) => {
      const task = await tx.get(taskPath);
      if (task === null || task.status !== 'claimed') return;
      tx.write({ kind: 'update', path: taskPath, data: { status: 'done', lastError: 'vehicle no longer needs a check' } });
    });
    return 'skipped';
  }
  if (deps.vehicleRegistry === null) {
    await settle(
      deps,
      taskPath,
      'failed',
      'The server has no DVLA key yet (DVLA_VES_API_KEY), so vehicles cannot be checked. See docs/runbooks/integrations.md.'
    );
    return 'failed';
  }

  try {
    const found = await deps.vehicleRegistry.lookup(vehicle.registration);
    const check: DvlaVehicleCheck = {
      checkedAt: deps.now(),
      registration: compactRegistration(vehicle.registration),
      found: found !== null,
      ...(found !== null ? { vehicle: found } : {}),
    };
    await recordVehicleChecked(deps, taskPath, vehicle, check);
    return 'checked';
  } catch (error) {
    const recoverable = (error as { recoverable?: boolean }).recoverable !== false;
    const message = error instanceof Error ? error.message : String(error);
    if (recoverable && attempts < MAX_OUTBOX_ATTEMPTS) {
      await settle(deps, taskPath, 'pending', message); // retried next run
      return 'retried';
    }
    await settle(deps, taskPath, 'failed', message);
    return 'failed';
  }
}

async function recordVehicleChecked(
  deps: DrainDeps,
  taskPath: string,
  vehicle: Vehicle,
  check: DvlaVehicleCheck
): Promise<void> {
  await deps.store.runTransaction(async (tx) => {
    const task = await tx.get(taskPath);
    if (task === null || task.status !== 'claimed') return; // already settled elsewhere
    const path = vehicleDoc(vehicle.tenantId, vehicle.vehicleId);
    const current = await tx.get(path);
    if (current !== null) tx.write({ kind: 'update', path, data: { dvla: { ...check } } });
    tx.write({ kind: 'update', path: taskPath, data: { status: 'done' } });
    // The plate is not repeated in the audit: the vehicle id leads to it.
    tx.write(
      systemAuditOp(deps, 'checkVehicle', { tenantId: vehicle.tenantId, vehicleId: vehicle.vehicleId, found: check.found })
    );
  });
}

async function settle(
  deps: DrainDeps,
  taskPath: string,
  status: 'pending' | 'failed',
  lastError: string
): Promise<void> {
  await deps.store.runTransaction(async (tx) => {
    const task = await tx.get(taskPath);
    if (task === null || task.status !== 'claimed') return;
    const type = task.type as OutboxTaskType;
    // Reads before writes. A price read that failed is also marked failed on
    // platformConfig/planPrices, so the back office says why.
    const prices =
      status === 'failed' && type === 'readPlanPrice'
        ? (((await tx.get(planPricesDoc())) as PlanPrices | null) ?? {})
        : null;
    const linkImport = status === 'failed' && type === 'importPlanLinks' ? await tx.get(linkImportDoc()) : null;
    tx.write({ kind: 'update', path: taskPath, data: { status, lastError } });
    if (status === 'failed') {
      const detail =
        type === 'sendInvoiceEmail' || type === 'closeJob' || type === 'notifyLoadAccepted'
          ? { jobId: task.jobId, lastError }
          : type === 'readPlanPrice' || type === 'syncPlanPrice'
            ? { tier: task.tier, lastError }
            : type === 'importPlanLinks'
              ? { lastError }
            : type === 'checkVehicle'
              ? { tenantId: task.tenantId, vehicleId: task.vehicleId, lastError }
            : type === 'sendTestInvoiceEmail'
              ? { recipientEmail: task.recipientEmail, lastError }
              : { loadId: task.loadId, lastError };
      tx.write(systemAuditOp(deps, `${type}.failed`, detail));
      if (type === 'importPlanLinks') {
        tx.write({
          kind: 'set',
          path: linkImportDoc(),
          data: { status: 'failed', requestedAt: linkImport?.requestedAt ?? deps.now(), finishedAt: deps.now(), lastError },
        });
      }
      const tier = task.tier as PlanTier | undefined;
      const entry = prices !== null && tier !== undefined ? prices[tier] : undefined;
      if (prices !== null && tier !== undefined && entry?.status === 'checking' && entry.link === task.link) {
        tx.write({
          kind: 'set',
          path: planPricesDoc(),
          data: { ...prices, [tier]: { ...entry, status: 'failed', lastError, finishedAt: deps.now() } },
        });
      }
    }
  });
}

function systemAuditOp(deps: DrainDeps, action: string, detail: Record<string, unknown>) {
  const auditId = deps.newId('audit');
  return {
    kind: 'create' as const,
    path: auditDoc(auditId),
    data: { auditId, action, actorId: 'system', at: deps.now(), source: 'system', ...detail },
  };
}
