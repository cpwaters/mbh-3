import { z } from 'zod';
import {
  adrCertificateStatus,
  adrRefusal,
  AppError,
  canTransitionLoad,
  isActiveJobStatus,
  isTenantSuspended,
  isTrackingAllowed,
  type Job,
  type JobEvent,
  type JobStatus,
  type Load,
  type OutboxTask,
  type LoadStatus,
  type Role,
  type Tenant,
  type UserProfile,
} from '@mbh/domain';
import {
  jobDoc,
  jobEventDoc,
  jobsCollection,
  listingDoc,
  loadDoc,
  outboxTaskDoc,
  tenantDoc,
  userProfileDoc,
} from '@mbh/paths';
import type { DocData } from '@mbh/provider-interfaces';
import type { ActionHandler } from '../context.js';
import { requireMember } from '../require-member.js';
import { requireTenantCapability } from '../require-capability.js';
import { requireAcceptPlan } from '../require-plan.js';
import { zodParse } from '../parse.js';
import { readCarrierContact } from '../carrier-contact.js';

// Carriers accept loads. Roles allowed to accept.
const ACCEPT_ROLES: readonly Role[] = ['owner', 'driver'];

const acceptLoadSchema = z.object({
  carrierTenantId: z.string().min(1),
  loadId: z.string().min(1),
});

export type AcceptLoadPayload = z.infer<typeof acceptLoadSchema>;

export interface AcceptLoadResult extends DocData {
  jobId: string;
}

// The atomic acceptance: CAS the load available -> matched, create the
// cross-tenant Job + its first append-only event, all in one transaction.
// Enforces one-active-job-per-driver from committed state inside the tx.
export const acceptLoadHandler: ActionHandler<AcceptLoadPayload, AcceptLoadResult> = {
  type: 'acceptLoad',
  idempotent: true,
  parse: zodParse(acceptLoadSchema),
  async execute(tx, ctx, payload) {
    const driver = await requireMember(tx, payload.carrierTenantId, ctx.actorId, ACCEPT_ROLES);
    const carrier = await requireTenantCapability(tx, payload.carrierTenantId, 'carrier');
    await requireAcceptPlan(tx, carrier, ctx.now);

    const loadData = await tx.get(loadDoc(payload.loadId));
    if (loadData === null) {
      throw new AppError('not-found', 'That load no longer exists.');
    }
    const load = loadData as unknown as Load;
    if (load.status !== ('available' satisfies LoadStatus) || !canTransitionLoad(load.status, 'matched')) {
      throw new AppError('conflict', 'That load has already been taken.', { recoverable: false });
    }
    // Held off the board for a price below its diesel cost (drain.ts).
    if (load.fuelHold !== undefined) {
      throw new AppError('conflict', 'That load is no longer available.', { recoverable: false });
    }
    // Suspending a shipper withdraws its listings, but a carrier holding a
    // stale browse could still try — the load is not on offer, so say so.
    const shipper = (await tx.get(tenantDoc(load.tenantId))) as unknown as Tenant | null;
    if (shipper !== null && isTenantSuspended(shipper)) {
      throw new AppError('conflict', 'That load is no longer available.', { recoverable: false });
    }

    // Dangerous goods: only a driver holding an ADR certificate that is in
    // date today may take the load. The accepting member is the driver.
    if (load.consignment.adrRequired === true) {
      const profile = (await tx.get(userProfileDoc(ctx.actorId))) as unknown as UserProfile | null;
      const refusal = adrRefusal(adrCertificateStatus(profile?.adrCertificate, ctx.now), profile?.adrCertificate);
      if (refusal !== null) {
        throw new AppError('forbidden', refusal, { recoverable: false });
      }
    }

    // One active job per driver — checked against committed state in the tx.
    const existingJobs = await tx.query({
      collection: jobsCollection(),
      filters: [{ field: 'driverActorId', op: '==', value: ctx.actorId }],
    });
    const hasActive = existingJobs.some((row) => isActiveJobStatus(row.data.status as JobStatus));
    if (hasActive) {
      throw new AppError('conflict', 'Complete your current job before accepting another.', {
        recoverable: false,
      });
    }

    // Who has the load and how to reach them: shown to the shipper on the
    // load and emailed to it. Read now, with the rest, before any write.
    const carrierContact = await readCarrierContact(tx, payload.carrierTenantId, ctx.actorId);

    const jobId = ctx.newId('job');
    const job: Job = {
      jobId,
      loadId: load.loadId,
      shipperTenantId: load.tenantId,
      carrierTenantId: payload.carrierTenantId,
      driverActorId: ctx.actorId,
      status: 'accepted',
      createdAt: ctx.now,
      // Denormalize the delivery details + agreed price so the driver's home
      // and earnings render without reading the shipper-private load.
      origin: load.origin,
      destination: load.destination,
      ...(load.postingDetails?.sourceCompanyName
        ? { originCompanyName: load.postingDetails.sourceCompanyName }
        : {}),
      ...(load.postingDetails?.destinationCompanyName
        ? { destinationCompanyName: load.postingDetails.destinationCompanyName }
        : {}),
      ...(load.consignment.adrRequired === true ? { adrRequired: true } : {}),
      priceGbpPence: load.priceGbpPence,
      ...(load.route !== undefined ? { route: load.route } : {}),
      // Decided now from all three parties' switches; the founder's controls
      // re-decide it if one is flipped while the job is under way.
      trackingAllowed: isTrackingAllowed({ shipper, carrier, driver }),
      carrierContact,
    };
    const eventId = ctx.newId('evt');
    const event: JobEvent = {
      eventId,
      jobId,
      type: 'job.accepted',
      at: ctx.now,
      actorId: ctx.actorId,
      source: 'member',
    };

    // Tell the shipper who has its load and how to reach them. Queued in the
    // same batch as the acceptance; the drain sends it (never this request).
    const notifyTaskId = ctx.newId('task');
    const notifyTask: OutboxTask = {
      taskId: notifyTaskId,
      type: 'notifyLoadAccepted',
      status: 'pending',
      tenantId: load.tenantId,
      jobId,
      attempts: 0,
      createdAt: ctx.now,
    };

    tx.write({ kind: 'update', path: loadDoc(load.loadId), data: { status: 'matched' } });
    // The load is taken — remove it from the carrier browse projection.
    tx.write({ kind: 'delete', path: listingDoc(load.loadId) });
    tx.write({ kind: 'create', path: jobDoc(jobId), data: { ...job } });
    tx.write({ kind: 'create', path: jobEventDoc(jobId, eventId), data: { ...event } });
    tx.write({ kind: 'create', path: outboxTaskDoc(notifyTaskId), data: { ...notifyTask } });

    return {
      result: { jobId },
      auditDetail: { jobId, loadId: load.loadId, carrierTenantId: payload.carrierTenantId },
    };
  },
};
