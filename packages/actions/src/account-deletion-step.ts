import {
  DELETED_USER_NAME,
  MAX_OUTBOX_ATTEMPTS,
  nextAccountDeletionStep,
  usernameKey,
  type AccountDeletionStep,
  type Job,
  type JobCarrierContact,
  type Load,
  type OutboxTask,
  type ProfileContact,
  type Tenant,
  type UserProfile,
} from '@mbh/domain';
import {
  addressBookCollection,
  auditCollection,
  auditDoc,
  invitesCollection,
  jobEventsCollection,
  jobsCollection,
  listingDoc,
  loadsCollection,
  memberDoc,
  tenantDoc,
  userProfileDoc,
  usernameDoc,
} from '@mbh/paths';
import type { DocData, WriteOp } from '@mbh/provider-interfaces';
import type { DrainDeps, ProcessOutcome } from './drain.js';

// Erasing a person who deleted their account (account-deletion.ts), queued by
// deleteAccount. The steps run in order in one go, the next step saved after
// each, so a failure resumes where it stopped. Every step is safe to repeat.
//
//   subscriptions  stop at once (no refund) the plan of each company closing
//   trail          delete their location trail; strip positions from audits
//   jobs           their name and contact details out of jobs and loads
//   records        memberships to "Deleted user"; closing companies closed;
//                  profile and username deleted
//   login          delete their login

// Firestore takes at most 500 writes in one batch.
const BATCH = 400;

// Audit fields that hold something about a person rather than the business.
const PERSONAL_AUDIT_FIELDS = ['lat', 'lng', 'recipientEmail', 'adrCertificateNumber', 'expiresOn'];

class StepError extends Error {
  constructor(
    message: string,
    readonly recoverable: boolean
  ) {
    super(message);
  }
}

export async function processDeleteAccount(deps: DrainDeps, taskPath: string): Promise<ProcessOutcome> {
  const task = await deps.store.runTransaction(async (tx) => {
    const t = (await tx.get(taskPath)) as (OutboxTask & Record<string, unknown>) | null;
    if (t === null || t.status !== 'pending') return null; // lost the race
    tx.write({ kind: 'update', path: taskPath, data: { status: 'claimed', claimedAt: deps.now(), attempts: t.attempts + 1 } });
    return t;
  });
  if (task === null) return 'skipped';
  const attempts = task.attempts + 1;
  if (task.actorId === undefined) {
    await finish(deps, taskPath, { status: 'failed', lastError: 'no person on the task' });
    return 'failed';
  }

  let step: AccountDeletionStep | null = (task.step as AccountDeletionStep | undefined) ?? 'subscriptions';
  while (step !== null) {
    try {
      await runStep(deps, task, step);
    } catch (error) {
      const recoverable = (error as { recoverable?: boolean }).recoverable !== false;
      const message = error instanceof Error ? error.message : String(error);
      if (recoverable && attempts < MAX_OUTBOX_ATTEMPTS) {
        await finish(deps, taskPath, { status: 'pending', step, lastError: message });
        return 'retried';
      }
      await finish(deps, taskPath, { status: 'failed', step, lastError: message }, () => [
        auditOp(deps, 'deleteAccount.failed', { deletedActorId: task.actorId, step, lastError: message }),
      ]);
      return 'failed';
    }
    step = nextAccountDeletionStep(step);
    if (step !== null) await finish(deps, taskPath, { status: 'claimed', step, attempts: 0 });
  }

  await finish(deps, taskPath, { status: 'done' }, () => [
    auditOp(deps, 'deleteAccount', { deletedActorId: task.actorId, closedTenantIds: task.closeTenantIds ?? [] }),
  ]);
  return 'erased';
}

async function finish(deps: DrainDeps, taskPath: string, data: DocData, extra: () => WriteOp[] = () => []): Promise<void> {
  await deps.store.runTransaction(async (tx) => {
    const t = await tx.get(taskPath);
    if (t === null || t.status !== 'claimed') return;
    tx.write({ kind: 'update', path: taskPath, data });
    for (const op of extra()) tx.write(op);
  });
}

function runStep(deps: DrainDeps, task: OutboxTask, step: AccountDeletionStep): Promise<void> {
  const actorId = task.actorId as string;
  if (step === 'subscriptions') return endSubscriptions(deps, task.closeTenantIds ?? []);
  if (step === 'trail') return eraseTrail(deps, actorId);
  if (step === 'jobs') return eraseFromJobs(deps, actorId, task.tenantIds ?? [], task.closeTenantIds ?? []);
  if (step === 'records') return eraseRecords(deps, actorId, task.tenantIds ?? [], task.closeTenantIds ?? []);
  return deleteLogin(deps, actorId);
}

async function inBatches(deps: DrainDeps, ops: WriteOp[]): Promise<void> {
  for (let i = 0; i < ops.length; i += BATCH) await deps.store.runBatch(ops.slice(i, i + BATCH));
}

async function endSubscriptions(deps: DrainDeps, closing: readonly string[]): Promise<void> {
  for (const tenantId of closing) {
    const tenant = (await deps.store.getDoc(tenantDoc(tenantId))) as unknown as Tenant | null;
    const billing = tenant?.billing;
    if (billing?.stripeSubscriptionId === undefined || billing.status === 'canceled') continue;
    if (deps.subscriptions === null) {
      throw new StepError(
        'The server has no Stripe key yet (STRIPE_SECRET_KEY), so it cannot stop the company’s subscription.',
        false
      );
    }
    await deps.subscriptions.cancelNow(billing.stripeSubscriptionId);
    await deps.store.runBatch([
      {
        kind: 'update',
        path: tenantDoc(tenantId),
        data: { billing: { ...billing, status: 'canceled', cancelAtPeriodEnd: false, updatedAt: deps.now() } as DocData },
      },
    ]);
  }
}

async function eraseTrail(deps: DrainDeps, actorId: string): Promise<void> {
  const ops: WriteOp[] = [];
  const jobs = await deps.store.query({ collection: jobsCollection(), filters: [{ field: 'driverActorId', op: '==', value: actorId }] });
  for (const row of jobs) {
    const jobId = (row.data as unknown as Job).jobId;
    const points = await deps.store.query({
      collection: jobEventsCollection(jobId),
      filters: [{ field: 'type', op: '==', value: 'job.routePoint' }],
    });
    for (const p of points) ops.push({ kind: 'delete', path: p.path });
  }
  const audits = await deps.store.query({ collection: auditCollection(), filters: [{ field: 'actorId', op: '==', value: actorId }] });
  for (const a of audits) {
    if (!PERSONAL_AUDIT_FIELDS.some((f) => f in a.data)) continue;
    const kept = Object.fromEntries(Object.entries(a.data).filter(([k]) => !PERSONAL_AUDIT_FIELDS.includes(k)));
    ops.push({ kind: 'set', path: a.path, data: { ...kept, erased: true } });
  }
  await inBatches(deps, ops);
}

const same = (a: string | undefined, b: string | undefined) =>
  a !== undefined && b !== undefined && a.trim() !== '' && a.trim().toLowerCase() === b.trim().toLowerCase();

function withoutKeys<T extends object>(obj: T, keys: readonly string[]): T {
  return Object.fromEntries(Object.entries(obj).filter(([k]) => !keys.includes(k))) as T;
}

async function eraseFromJobs(
  deps: DrainDeps,
  actorId: string,
  tenantIds: readonly string[],
  closing: readonly string[]
): Promise<void> {
  const profile = (await deps.store.getDoc(userProfileDoc(actorId))) as unknown as UserProfile | null;
  const name = profile?.displayName;
  const email = profile?.email;
  const phone = profile?.companyContact?.phone;
  const contactName = profile?.companyContact?.name;
  const contactEmail = profile?.companyContact?.email;
  const isTheirName = (s: string | undefined) => same(s, name) || same(s, contactName);
  const isTheirEmail = (s: string | undefined) => same(s, email) || same(s, contactEmail);

  const ops = new Map<string, WriteOp>();
  const scrub = (row: { path: string; data: DocData }, driver: boolean) => {
    const job = (ops.get(row.path) as { data?: DocData } | undefined)?.data ?? row.data;
    const contact = (job as unknown as Job).carrierContact;
    let next: JobCarrierContact | undefined = contact;
    if (contact !== undefined) {
      const drop = [
        ...(isTheirName(contact.contactName) ? ['contactName'] : []),
        ...(isTheirEmail(contact.email) ? ['email'] : []),
        ...(same(contact.phone, phone) ? ['phone'] : []),
      ];
      next = withoutKeys(contact, drop);
      if (driver || isTheirName(contact.driverName)) next = { ...next, driverName: DELETED_USER_NAME };
    }
    const emailedTo = (job as unknown as Job).carrierDetailsEmailedTo;
    const drop = isTheirEmail(emailedTo) ? ['carrierDetailsEmailedTo'] : [];
    ops.set(row.path, { kind: 'set', path: row.path, data: { ...withoutKeys(job, drop), ...(next !== undefined ? { carrierContact: next } : {}) } });
  };

  for (const row of await deps.store.query({ collection: jobsCollection(), filters: [{ field: 'driverActorId', op: '==', value: actorId }] })) {
    scrub(row, true);
  }
  for (const tenantId of tenantIds) {
    for (const field of ['carrierTenantId', 'shipperTenantId'] as const) {
      for (const row of await deps.store.query({ collection: jobsCollection(), filters: [{ field, op: '==', value: tenantId }] })) {
        scrub(row, false);
      }
    }
  }

  // Loads of a company closing with them: the contacts they typed for
  // themselves, and anything still on the board withdrawn.
  const blank: ProfileContact = { name: '', email: '', phone: '' };
  const theirs = (c: ProfileContact | undefined) => c !== undefined && (isTheirName(c.name) || isTheirEmail(c.email));
  for (const tenantId of closing) {
    for (const row of await deps.store.query({ collection: loadsCollection(), filters: [{ field: 'tenantId', op: '==', value: tenantId }] })) {
      const load = row.data as unknown as Load;
      const details = load.postingDetails;
      const update: DocData = {};
      if (details !== undefined && (theirs(details.sourceContact) || theirs(details.destinationContact))) {
        update.postingDetails = {
          ...details,
          sourceContact: theirs(details.sourceContact) ? blank : details.sourceContact,
          destinationContact: theirs(details.destinationContact) ? blank : details.destinationContact,
        } as unknown as DocData;
      }
      if (load.status === 'available') {
        update.status = 'cancelled';
        ops.set(listingDoc(load.loadId), { kind: 'delete', path: listingDoc(load.loadId) });
      }
      if (Object.keys(update).length > 0) ops.set(row.path, { kind: 'update', path: row.path, data: update });
    }
  }
  await inBatches(deps, [...ops.values()]);
}

async function eraseRecords(
  deps: DrainDeps,
  actorId: string,
  tenantIds: readonly string[],
  closing: readonly string[]
): Promise<void> {
  const ops: WriteOp[] = [];
  for (const tenantId of tenantIds) {
    if ((await deps.store.getDoc(memberDoc(tenantId, actorId))) === null) continue;
    ops.push({
      kind: 'update',
      path: memberDoc(tenantId, actorId),
      data: { displayName: DELETED_USER_NAME, status: 'disabled', deletedAt: deps.now() },
    });
  }
  for (const tenantId of closing) {
    ops.push({ kind: 'update', path: tenantDoc(tenantId), data: { status: 'closed', closedAt: deps.now() } });
    for (const row of await deps.store.query({ collection: addressBookCollection(tenantId) })) {
      ops.push({ kind: 'delete', path: row.path });
    }
    const invites = await deps.store.query({
      collection: invitesCollection(),
      filters: [
        { field: 'createdByTenantId', op: '==', value: tenantId },
        { field: 'status', op: '==', value: 'pending' },
      ],
    });
    for (const row of invites) ops.push({ kind: 'update', path: row.path, data: { status: 'revoked' } });
  }
  const profile = (await deps.store.getDoc(userProfileDoc(actorId))) as unknown as UserProfile | null;
  if (profile !== null) {
    const key = profile.username !== undefined && profile.username.trim() !== '' ? usernameKey(profile.username) : '';
    if (key !== '') {
      const claim = await deps.store.getDoc(usernameDoc(key));
      if (claim !== null && claim.actorId === actorId) ops.push({ kind: 'delete', path: usernameDoc(key) });
    }
    ops.push({ kind: 'delete', path: userProfileDoc(actorId) });
  }
  await inBatches(deps, ops);
}

async function deleteLogin(deps: DrainDeps, actorId: string): Promise<void> {
  if (deps.accounts === null) throw new StepError('The server cannot reach the sign-in accounts.', false);
  await deps.accounts.deleteLogin(actorId);
}

function auditOp(deps: DrainDeps, action: string, detail: Record<string, unknown>): WriteOp {
  const auditId = deps.newId('audit');
  return {
    kind: 'create',
    path: auditDoc(auditId),
    data: { auditId, action, actorId: 'system', at: deps.now(), source: 'system', ...detail },
  };
}
