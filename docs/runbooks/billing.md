# Runbook: switching on subscriptions

Billing ships dormant. Until the steps below are done, every shipper can post
as many loads as they like, the Billing page says that plans are not enforced
yet, and the webhook answers 503 to everything.

**MyBackHaul uses Stripe's live mode only.** Running test and live side by
side made it too easy to mix them up: a test link takes no real money, and a
test key sees none of the live links. So keep the Stripe Dashboard's **Test
mode** switched off throughout. The app holds to it: the back office refuses a
test-mode link (`buy.stripe.com/test_…`, `billing.stripe.com/p/login/test_…`),
and `stripe:check` and `stripe:provision` refuse a test key (`sk_test_…`,
`rk_test_…`). Every key, link and webhook secret below is the live one.

Secrets in this runbook (your Stripe secret key and the webhook signing
secret) go only where it says: your own shell and GitHub's secret store.
Never put them in a chat, an issue, a commit or a file in the repo.

## Payment Links or Subscriptions?

Both, in different places. A **payment link** is the checkout page a shipper or
driver is sent to from Billing, so the plans' links live under **Payment
Links**. When someone pays through a link that sells a *monthly recurring*
price, Stripe creates a **Subscription** for them, under **Billing →
Subscriptions**. That subscription is what renews each month and what the
webhook reports to MyBackHaul. The plans themselves (products and prices) live
under **Product catalogue**. Nothing needs moving. What matters is that each
link sells a recurring monthly price tagged with its plan's lookup key, and
`pnpm stripe:check` tells you whether it does.

## 0. Check what is there already

    STRIPE_SECRET_KEY=rk_live_... pnpm stripe:check

A restricted key with read access is enough; the check changes nothing. It
compares the account with what the backend expects and lists each problem:

- **Prices:** a plan with no price tagged `mbh_<plan>_monthly`, an untagged
  subscription price (subscribers to it would get no plan), or a price that is
  not monthly.
- **Payment links:** a link selling a one-off price (that takes a payment, not
  a subscription) or an untagged price.
- **Webhook:** no endpoint at `/api/billing/webhook`, or missing events.
- **Customer portal:** the login page is off.

At the end it prints the links, prices and portal URL to paste into the back
office.

### If you made products, prices or links by hand

The check lists your untagged prices with their ids (`price_...`). Tell
provisioning which plan each one is, and it **tags your prices** instead of
making new ones. It also reuses a link that already sells the right price:

    STRIPE_SECRET_KEY=sk_live_... \
    ADOPT_PRICES=starter=price_AAA,growth=price_BBB,fleet=price_CCC,driver_new=price_DDD,driver_fleet=price_EEE,driver_pro=price_FFF,dual_operator=price_GGG \
    pnpm stripe:provision

Any plan left out of `ADOPT_PRICES` gets a fresh price at the amount in step 1.
A price must be a monthly subscription price to be adopted. Afterwards, archive
any links the check flagged as one-off or untagged so nobody pays through them,
then run `pnpm stripe:check` again until it reports no problems.

## 1. Set the prices (optional)

The provisioning script creates these monthly GBP prices unless told
otherwise: Starter £49, Growth £129 and Fleet £299 for shippers, Driver
New £7.99, Driver Fleet £14.99 and Driver Pro £24.99 for drivers, and
Dual Operator Unlimited £319 for a company that does both. **They are
placeholders.** To use your own, set them in pence when you run step 2:

    STARTER_PENCE=3900 GROWTH_PENCE=9900 FLEET_PENCE=24900 \
    DRIVER_NEW_PENCE=699 DRIVER_FLEET_PENCE=1299 DRIVER_PRO_PENCE=1999 \
    DUAL_OPERATOR_PENCE=29900

These are only the starting prices. Change them later from the back office
(see "Changing a price" below), not in the Stripe dashboard.

## 2. Provision Stripe

In your own terminal, from the repo root:

    STRIPE_SECRET_KEY=sk_live_... pnpm stripe:provision

This sets up the following through Stripe's API:
- one product and one monthly price per tier, each tagged with its lookup key
- a payment link for each tier, which returns the customer to
  `/app/billing?checkout=done`
- the customer portal (card, invoices, cancel at period end, switch tier) with
  its login page
- the webhook endpoint at `https://mybackhaul-app.web.app/api/billing/webhook`

It is safe to run again: on a second run it finds everything it made and
creates nothing new.

## 3. Give the deploy the webhook secret

The first run prints the webhook signing secret (`whsec_…`). Stripe shows it
only once. Copy it straight into:

GitHub → the repo → Settings → Secrets and variables → Actions → New
repository secret, named `STRIPE_WEBHOOK_SECRET`.

Then re-run the latest `ci` workflow on main (Actions → ci → Run workflow) so
the deploy writes it into the function's environment. smoke:prod then expects
400 rather than 503 for a forged signature.

If you lose the secret, roll it in the Stripe dashboard (Developers →
Webhooks → the endpoint → Roll secret) and update the GitHub secret.

## 4. Paste the links into the back office

In /app/admin → Billing, paste the seven payment links (three shipper plans,
the three Driver plans and Dual Operator Unlimited) and the portal link
the script printed, along with the monthly prices to display. Save, leaving "Enforce plans" off.

## 4a. Let the back office read prices from Stripe

Prices are set **in Stripe only**, never from the app. The back office shows
each plan's price as Stripe has it: once a payment link is saved, the drain
reads what that link sells and shows "£… / month, from Stripe" beside it. The
same figure appears on the shippers' and drivers' Billing page.

For that, give the server a Stripe key: GitHub → the repo → Settings →
Secrets and variables → Actions → New repository secret, named
`STRIPE_SECRET_KEY`. Then re-run the `ci` workflow.

A **restricted key** with **Read** on Payment Links and Prices is all it
needs (Developers → API keys → Create restricted key, with Test mode off: a
live key, `rk_live_…`). Without it, each
plan's row says the server has no Stripe key, and no prices are shown.

### Filling the links in from Stripe

Rather than copying each link by hand, press **Fill links from Stripe** in
Admin → Billing. Within about a minute the server goes through your live
payment links and fills in each plan's, with its price. For each plan it
picks a switched-on link selling a monthly pounds price that is that plan's:
by its tag (as `stripe:provision` makes them) or, for one made by hand, by
its product being named after the plan ("Growth" or "MyBackHaul Growth"). It
prefers one `stripe:provision` made, then the newest. Plans it
finds no such link for keep what they had, and the page names them. The
customer portal link is not filled in: paste that by hand. Press **Save
billing settings** afterwards only if you change anything else.

### Changing a price

1. In Stripe, make the new monthly price on the plan's product and tag it as
   the plan, as step 0 describes (`ADOPT_PRICES=growth=price_…
   pnpm stripe:provision` does both the tag and a payment link for it).
2. In /app/admin → Billing, paste the plan's new payment link and save, or,
   if the plan's existing link now sells the new price, press **Refresh prices
   from Stripe**.
3. Within about a minute the row shows the new price from Stripe.

Anyone already subscribed keeps paying the price they signed up at: Stripe
never moves an existing subscription by itself. Their plan is still
recognised from the old price's `mbh_tier` tag.

A row says in red when a link can't be used, and why:
- it's switched off;
- it takes a one-off payment;
- it isn't monthly, or isn't in pounds;
- it sells a price tagged as another plan.

A price made by hand in the Stripe Dashboard, with no plan tag, is fine: pasting
its link into a plan's row tells the app which plan it is. The app remembers
every price it has read as each plan's (`platformConfig/pricePlans`), so a
subscriber to that price gets the plan, even after you move the plan on to a
new link.

### Renewal terms on Stripe's checkout page

Every time the drain reads a plan's link (saving a link, **Refresh prices from
Stripe**, **Fill links from Stripe**), it puts the renewal terms beside that
link's pay button. They come from `renewalTerms` in `packages/domain/src/billing.ts`:

> This subscription renews automatically at £49.00 every month until you
> cancel. Cancel at any time in MyBackHaul under Billing, Cancel subscription.
> Your plan then stays active until the end of the month you have paid for,
> and you will not be charged again.

The price is the link's own, so the terms change with it. A link that already
says exactly this is left alone. Stripe shows the text under **Payment Links →
the link → Custom text → Pay button**. Don't edit it there, because the next
read puts it back.

**After deploying this for the first time**, press **Refresh prices from
Stripe** once, so the links you already have get the terms.

### Cancelling

An owner cancels on the Billing page (**Cancel subscription**, then confirm). The
drain sets `cancel_at_period_end` on the subscription (`changeSubscription`),
so the plan runs to the end of the month already paid for and is not
charged again. **Keep my subscription** takes the cancellation back until then.
The customer portal still offers the same cancellation, plus the card and
invoices. A failure (no Stripe key, or Stripe refusing) shows on the owner's
Billing page and in Activity as `changeSubscription.failed`.

## 5. Prove it end to end

There is no test mode, so this is one real, small payment that you then
refund.

1. Sign in as a driver (a carrier company), open Billing, choose Driver New
   (the cheapest plan), and pay with your own card.
2. You land back on Billing. Within a minute the plan shows as the one you
   chose, with a renewal date.
3. In the back office, Activity shows "recordBillingEvent" from the system,
   and Billing lists the shipper on that plan.
4. Use "Manage subscription" to switch tier, then cancel. Both show up the
   same way.
5. In the Stripe Dashboard, refund the payment (Payments → the payment →
   Refund).

## 6. Enforce

Tick "Enforce plans" in the back office and save. From then on:
- Every company gets everything free for 30 days from sign-up. Companies
  created before trials existed count 30 days from when they were created,
  so many will already be past it. Give any you want to keep a plan first
  (below).
- After the trial, a company with no plan can post **one load a month** and
  pick up **one load a month**. The month resets on the 1st.
- A shipper plan lifts posting (Starter 25 a month, Growth 100, Fleet
  unlimited).
- A Driver plan lifts pick-ups: Driver New to 20 a month, Driver Fleet to
  60 a month, Driver Pro to unlimited.
- A Dual Operator (a company that both ships and carries): while **Dual Operator
  accounts** is off under Admin → Features (the default), it is offered the
  shipper and Driver plans like anyone else. Switch it on and it is offered
  one plan only, Dual Operator Unlimited, which lifts both; the same
  rule applies when you give it a plan free. Paste that plan's link first.
- Jobs already accepted carry on regardless.

To give a pilot customer a plan without payment, open their company page →
Plan, choose the plan and how long (7, 14 or 30 days, or no end date), then
"Give plan free". When it runs out, the company falls back to whatever it
pays for, or to its trial or free.
