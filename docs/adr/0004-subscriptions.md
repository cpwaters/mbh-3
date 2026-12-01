# ADR-0004: Subscriptions — Stripe payment links, a verified webhook, and allowances

## Status

Accepted. Built; dormant until the founder provisions Stripe and switches
enforcement on (docs/runbooks/billing.md).

## Context

The product brief settles who pays and how: shippers pay, drivers ride free.
There are three Stripe tiers (Starter / Growth / Fleet), the tier is derived
from the Price, and there is no per-load commission. Architecture.md sets the
shape: Checkout + Customer Portal + a signature-verified webhook, fail-closed
until secrets exist, provisioned through the REST API, with system-only status
recording.

Two non-negotiables constrain how:

- **#6, third-party calls never happen synchronously in a user request.**
  Creating a Checkout Session or a Portal Session on click is exactly such a
  call.
- **#2, one mutation path.** "No … webhook writes business documents
  directly."

## Decision

1. **Payment Links, not Checkout Sessions.** Each tier has a payment link
   created once by provisioning. The Billing page appends
   `client_reference_id=<tenantId>` (plus `prefilled_email`), so Stripe
   carries the company through to `checkout.session.completed`. No server
   call happens in the request, and nothing is waiting on the drain.
2. **The portal's no-code login page, not Portal Sessions.** Provisioning
   enables `login_page` on our portal configuration. The app links to it, and
   the customer gets a one-time code by email. Again, no server call.
3. **The webhook is the only way Stripe's word enters the system.** POST
   `/api/billing/webhook` (on the existing dispatch function, so still two
   functions) does three things:
   - verifies the `Stripe-Signature` HMAC itself (no SDK; @mbh/provider-stripe)
   - maps the body through @mbh/wire's Zod schema to a domain `BillingEvent`
   - dispatches `recordBillingEvent` as a **system** action. `ctx.source` is
     set by the boundary, never by the request, so a member (the founder
     included) is refused it through `/api/dispatch`.

   The Stripe event id is the idempotency key, so a redelivery is answered
   from the marker. With no `STRIPE_WEBHOOK_SECRET` the route answers 503 to
   everything, and smoke:prod checks that a forged signature never gets a 2xx.
4. **Out-of-order events.** Stripe does not order `checkout.session.completed`
   (which names the company) before the subscription events (which name the
   plan). Both accumulate in `billingCustomers/{customerId}`, and the company's
   `billing` map is projected whenever both halves are known. Each
   subscription event's Stripe timestamp is kept, so a late, older event
   cannot roll the plan back.
5. **Tier from the price's lookup key** (`mbh_<tier>_monthly`). It travels on
   every subscription event, so no price-id mapping is configured anywhere.
   An unknown key or status entitles to nothing (fail closed on money).
6. **What a plan buys is a monthly allowance of posted loads**: Free 3,
   Starter 25, Growth 100, Fleet unlimited. Counted inside postLoad's
   transaction, cancelled loads included. Carrier work is never metered.
   `past_due` keeps the plan while Stripe retries, and `unpaid` or `canceled`
   ends it.
7. **Enforcement is a founder switch** (`platformConfig/billing.enforced`, set
   from the back office). Shipping this code changes nothing for anyone until
   it is on. Turning it on with no payment link is refused, because a shipper
   at their limit would have nowhere to pay.
8. **The founder can give a plan** (`setCompanyPlan`, an override beside the
   Stripe state, never over it). Removing the override returns the company to
   exactly what it pays for.

## Consequences

- Upgrading or downgrading an existing subscriber happens in the portal, not
  through a second payment link. The Billing page sends subscribers there.
- Prices live in Stripe and cannot change amount. A price change means a new
  Price with the lookup key moved to it. The display prices in the back office
  are just that: display.
- The allowance numbers are in `packages/domain/src/billing.ts`. Changing
  them is a code change, reviewed like any other.
- The webhook secret follows the SMTP stopgap (a GitHub Actions secret written
  to functions/.env at deploy) until the Secret Manager migration lands for
  both.

## Addendum (October 2026): a free trial for everyone, and a Driver plan

The founder extended the model: **every sign-up gets a 14-day free trial,
and drivers subscribe too**, at a lower individual price.

- **Trial.** `createTenant` stamps `trialEndsAt` (now + 14 days). Companies
  from before trials existed count 14 days from `createdAt`. A trial is full
  access: unlimited posting, and accepting loads. `effectivePlan` decides
  in this order: the founder's override, then a Stripe subscription in good
  standing, then the trial, then free. No card is taken for the trial.
  Subscribing during it starts billing then, so the Billing page says
  "choose a plan any time before then".
- **Driver plan** (`mbh_driver_monthly`, placeholder £9.99/month). Signing up
  as a carrier creates a one-person carrier company, so the plan sits on the
  company like any other plan. That means the same webhook, payment links
  and portal, with no per-person billing machinery. It buys **accepting
  loads**; for posting, it is the free allowance.
- **Accept gate.** Once the trial is over, `acceptLoad` needs any plan, a
  shipper plan included (a company that does both is covered by it). Work
  already accepted is never stopped: collecting and delivering stay free.
- Both gates still wait on the founder's enforcement switch.
- The portal's plan-switching offers the shipper plans only. The Driver plan
  has nothing to switch to.

## Addendum (November 2026): a 30-day trial, then one a day

The founder lengthened the trial and replaced the free tier's limits:

- **Trial: 30 days.** A trial ends 30 days after the company was created, or
  at the end stamped on it at sign-up if that is later. Companies stamped
  with the old 14 days therefore get the full 30.
- **Without a plan, after the trial: one load posted and one load picked up
  per UK day.** The day runs from midnight to midnight on the UK clock
  (`ukDayStart`, from the platform's own Europe/London time-zone data), not
  UTC.
  - The posting count includes cancelled loads.
  - The pick-up count is the company's accepted jobs, so a second driver at
    the same carrier is no way round it. A load handed back deletes its job
    and does not count.
- Shipper plans still lift posting to monthly allowances (Starter 25,
  Growth 100, Fleet unlimited). Any plan, the Driver plan included, makes
  pick-ups unlimited. The Driver plan does not lift posting.
- Both gates still wait on the founder's enforcement switch.

## Addendum (November 2026): three structured Driver plans

The founder asked for drivers to have a structured plan rather than a single
unlimited one, settling on three tiers:

- **Driver New:** 20 pick-ups a month (`mbh_driver_new_monthly`,
  placeholder £7.99).
- **Driver Fleet:** 60 pick-ups a month (`mbh_driver_fleet_monthly`,
  placeholder £14.99).
- **Driver Pro:** unlimited pick-ups (`mbh_driver_pro_monthly`, placeholder
  £24.99).
- **Without a plan:** one a day, as before.
- **Labels:** "Driver Fleet" is labelled with the prefix everywhere, so it is
  never confused with the shipper Fleet plan.
- **When the limit is hit:** monthly pick-ups count the carrier company's
  jobs since the 1st (UTC), in `acceptLoad`'s transaction. The refusal
  names the next step: New is pointed at Fleet or Pro, and Fleet at Pro.
- **Legacy data:** the single `driver` tier and the `mbh_driver_monthly` key
  from before the split are read as Driver New (`normalizeTier`), so a
  plan already given keeps working.
- **Portal:** every plan can now be switched to every other, because Stripe
  allows one product list per portal. A shipper choosing a Driver plan there
  only lowers its own posting allowance.

## Addendum (November 2026): one plan for a Dual Operator

The founder named a company signed up as both shipper and carrier a **Dual
Operator**, and decided it picks one plan only, unlimited both ways, and then asked for it to be built
behind a switch that stays off for now: **Dual Operator accounts**
(Admin → Features). While it is off, everything below is dormant and a
two-sided company is treated as before (a Carrier banner; every shipper and
Driver plan offered). With it on:

- **Dual Operator Unlimited:** unlimited posting and unlimited pick-ups
  (`mbh_dual_operator_monthly`, placeholder £319, a little under Fleet and
  Driver Pro together). It has its own price, payment link and portal entry,
  made by `stripe:provision` like the others.
- **The only plan such a company can choose.** `tiersFor(capabilities, on)`
  decides what is offered: shipper plans to a shipper-only company, Driver
  plans to a carrier-only one, and the combined plan alone to one that does
  both. The Billing page offers only these, and the founder's "give plan
  free" (`setCompanyPlan`) is held to the same rule. The combined plan is
  likewise refused to a one-sided company.
- **Without a plan:** one a day each way, as before. The refusal points a
  company that does both at the combined plan rather than at a one-sided
  one.
- **Existing subscriptions are untouched.** Entitlement still follows the
  tier paid for, so a two-sided company already on Fleet or a Driver plan
  keeps what it has; it is offered only the combined plan from now on.
- **The portal is account-wide.** Stripe's customer portal lists every
  plan for switching, and it cannot be narrowed per company. A subscribed
  company could still switch to another plan there; the Billing page never
  offers one.

## Addendum (December 2026): prices are set in Stripe, not the app

The founder briefly had the back office change a plan's price, by having the
drain make a new Stripe price and payment link, then asked for it to go:
**prices are changed in Stripe only.** The app keeps the payment links the
founder pastes, and reads from Stripe what each one sells. That is done by
the drain, never in a request: the readPlanPrice task, through a read-only
PlanCatalog. The result is shown read-only in the back office and as the
display price on the Billing page. A link that can't be a plan's is refused,
with the reason shown: switched off, one-off, not monthly, not GBP, untagged,
or another plan's. The server's Stripe key now needs read access only.

## Addendum (December 2026): Stripe live mode only

Running test and live mode side by side confused things, so MyBackHaul uses
**live mode only**. The back office refuses a test-mode payment or portal
link (`isStripeTestModeUrl`), and `stripe:check` and `stripe:provision`
refuse a test key (`isStripeLiveKey`). The runbook proves billing end to end
with one real Driver New payment, refunded afterwards.

## Addendum (December 2026): no plan tags needed

Prices made by hand in the Stripe Dashboard carry no plan tag, which left
the webhook unable to tell a subscriber's plan, and the back office refused
them. Instead, the founder's link says it: a price read from a plan's row is
remembered as that plan's in `platformConfig/pricePlans` (never removed, so
older prices keep their subscribers' plans). The webhook falls back to that
register when a price has no tag. Fill links from Stripe matches an untagged
price by its product's name. Tags still win when present, and a price tagged
as another plan is still refused.

