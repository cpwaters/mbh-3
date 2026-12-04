// Outbound work items. The ONLY place third-party delivery is triggered is the
// scheduled drain, which walks these, claims each with a status CAS, calls the
// provider, and records the outcome as a system-sourced action. Keeping the
// work as records (not fire-and-forget calls in the request path) is what makes
// external effects retriable, auditable, and offline-safe.

export type OutboxTaskType =
  | 'enrichLoadRoute'
  | 'sendInvoiceEmail'
  | 'notifyLoadAccepted'
  | 'sendTestInvoiceEmail'
  | 'closeJob'
  | 'readPlanPrice'
  | 'importPlanLinks'
  // Retired: prices are changed in Stripe only now. A leftover task is closed
  // as not done (drain.ts).
  | 'syncPlanPrice'
  | 'checkVehicle'
  // An owner's Cancel subscription (or Keep my plan) on the Billing page.
  | 'changeSubscription'
  // Erasing a person who deleted their account (account-deletion.ts).
  | 'deleteAccount';

// pending  -> eligible for the drain to claim
// claimed  -> a drain run holds it (crash-safe: reclaimed if the claim goes stale)
// done     -> the outcome was recorded
// failed   -> permanently gave up (unknown postcode, no route, or attempts spent)
export type OutboxStatus = 'pending' | 'claimed' | 'done' | 'failed';

export interface OutboxTask {
  taskId: string;
  type: OutboxTaskType;
  status: OutboxStatus;
  tenantId: string; // denormalized owning tenant
  loadId?: string; // enrichLoadRoute: the load this task enriches
  jobId?: string; // sendInvoiceEmail / closeJob / notifyLoadAccepted: the job this task acts on
  recipientEmail?: string; // sendTestInvoiceEmail: where to send the test (the requester's own profile email, captured at enqueue time)
  actorId?: string; // sendTestInvoiceEmail: who requested it — the ONLY outbox task type a client may ever read back (its own), so the founder toolbar can show whether the send actually succeeded instead of a permanent "Queued" with no outcome
  vehicleId?: string; // checkVehicle: the vehicle (under tenantId) to check with DVLA
  tier?: string; // readPlanPrice: the plan whose price is read
  link?: string; // readPlanPrice: the payment link to read it from
  pence?: number; // syncPlanPrice (retired): the price it would have set
  tenantIds?: string[]; // deleteAccount: every company the person was a member of
  closeTenantIds?: string[]; // deleteAccount: the companies that close with them
  step?: string; // deleteAccount: the next step (AccountDeletionStep)
  cancel?: boolean; // changeSubscription: true to stop at the end of the period, false to keep renewing
  attempts: number;
  createdAt: string;
  claimedAt?: string;
  lastError?: string;
}

// Give up after this many attempts. The 1-minute drain schedule IS the retry
// cadence, so this bounds a persistently-failing task to a few minutes.
export const MAX_OUTBOX_ATTEMPTS = 5;
