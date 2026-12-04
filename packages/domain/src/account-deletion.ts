// Deleting an account (docs/adr/0007-account-deletion.md).
//
// A person can delete their account from their profile. It is final: they
// type DELETE to confirm, their access ends at once, and within a minute or
// two the drain has erased what identifies them:
//   - their login and their profile (name, contact details, date of birth,
//     driving licence, ADR certificate, username);
//   - their location trail on every job they drove;
//   - their name and contact details where other records copied them.
// What is kept are the business records the other company in each deal also
// relies on, and which UK tax rules require for six years: jobs, invoices,
// proof of delivery, prices and dates. Their name there reads "Deleted user".
//
// A company whose only member is the person being deleted closes with them:
// a paid plan stops at once (no refund for the rest of the month), its open
// loads are withdrawn, and its saved addresses and pending invites go. A
// company with other members carries on; if the person is its only owner,
// someone else must be made owner first.

export const DELETED_USER_NAME = 'Deleted user';

// What the person types to confirm.
export const DELETE_ACCOUNT_CONFIRMATION = 'DELETE';

// The drain's steps, in order. Each is safe to run again.
export type AccountDeletionStep = 'subscriptions' | 'trail' | 'jobs' | 'records' | 'login';
export const ACCOUNT_DELETION_STEPS: readonly AccountDeletionStep[] = ['subscriptions', 'trail', 'jobs', 'records', 'login'];

export function nextAccountDeletionStep(step: AccountDeletionStep): AccountDeletionStep | null {
  const i = ACCOUNT_DELETION_STEPS.indexOf(step);
  return ACCOUNT_DELETION_STEPS[i + 1] ?? null;
}
