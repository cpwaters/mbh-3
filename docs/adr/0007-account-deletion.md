# ADR-0007: Deleting an account

Status: accepted, 2026-12-04

## Context

People must be able to delete their account entirely: it is their right under
UK GDPR (Article 17, right to erasure), and app stores and payment providers
expect it.

MyBackHaul's records are shared between companies. A job belongs to the
shipper and the carrier alike, and invoices must be kept for six years under
HMRC rules. Article 17(3)(b) lets personal data be kept where a legal
obligation requires it, and only that far.

## Decision

The founder's decisions, 2026-12-04:

1. **Business records are kept; the person's details are removed.**
   - Deleted:
     - the login (Firebase Authentication);
     - the profile: name, email, date of birth, driving licence, ADR
       certificate, company contact;
     - the username;
     - every location trail point on jobs they drove (`job.routePoint`
       events);
     - personal fields in their own audit entries: positions, email
       addresses, certificate numbers.
   - Kept, with "Deleted user" in place of the name:
     - jobs, status and delivery events, proof of delivery, invoices, prices
       and dates;
     - their memberships, disabled, so a company's history still adds up.
   - Kept unchanged:
     - other people's contact details on the same records;
     - Stripe's own customer and payment records, which are Stripe's to keep
       as the payment processor.
2. **Immediate and final.** The person types DELETE. Every membership is
   disabled in the same transaction, so access ends at once. The drain erases
   the rest within a minute or two. There is no grace period and no undo.
3. **A company whose only member is the person closes with them.**
   - Its paid plan stops at once with no refund for the rest of the period
     (Stripe `DELETE /v1/subscriptions/{id}`, no proration).
   - Its open loads are withdrawn.
   - Its saved addresses are deleted and its pending invites revoked.
   - It is marked `closed`.
4. **Refused, saying why,** while:
   - the person is driving a load not yet delivered;
   - they are the only owner of a company with other members (the founder
     makes someone else owner first, from the back office);
   - a company that would close has a load not yet delivered.

## How

- `deleteAccount` action (packages/actions/src/actions/delete-account.ts):
  checks the conditions, disables memberships and queues a `deleteAccount`
  task. Its audit entry names no one.
- The drain (packages/actions/src/account-deletion-step.ts) runs the steps in
  order and saves the next step after each one. Every step is safe to repeat,
  so a failure resumes where it stopped. The steps are:
  1. subscriptions
  2. trail
  3. jobs (names and contacts out of jobs, and out of the closing company's
     loads)
  4. records (memberships, closing companies, profile and username)
  5. login
- Erasing the trail and stripping audit fields is the one place records are
  changed rather than appended to. That is a legal requirement, and it
  overrides non-negotiable 1 for personal data only.

## Not covered yet

- A profile image or company logo in Cloud Storage. Logos belong to the
  company, and a profile image is a URL the person typed.
- Emails already sent (invoices, load-accepted notices). They are outside the
  system.
- Backups. Firestore point-in-time recovery keeps at most 7 days, after which
  erased data is gone from them too.
