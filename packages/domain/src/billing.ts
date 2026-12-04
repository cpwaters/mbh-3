import { formatGbp } from './money.js';

// Subscriptions. Every company starts with a 30-day free trial. After it,
// without a plan, a company may post one load a month and pick up one load a
// month; shipper plans lift the posting limit and the Driver plans — lower,
// individual prices — lift the pick-up limit to a monthly allowance
// (00-product-brief.md §1, ADR-0004). Tiers are derived from the Stripe Price — by the price's lookup
// key, which the provisioning script sets and which travels on every
// subscription event, so no price-id mapping is configured anywhere.
//
// A driver is a person, not a fleet: signing up as a carrier creates a
// one-person carrier company, so a Driver plan is held on that company like
// any other plan.

// The parts of a company the plan depends on. Loose on purpose: every field
// is optional, so a partial read (or a company that predates the field) is
// still a valid answer.
export interface PlanSubject {
  billing?: TenantBilling | undefined;
  createdAt?: string | undefined;
  trialEndsAt?: string | undefined;
}

export type ShipperTier = 'starter' | 'growth' | 'fleet';
export type DriverTier = 'driver_new' | 'driver_fleet' | 'driver_pro';
// For a Dual Operator (a company that both ships and carries): one plan,
// unlimited both ways.
// It is the only plan such a company can choose.
export type CombinedTier = 'dual_operator';
export type PlanTier = ShipperTier | DriverTier | CombinedTier;

// What a company is entitled to right now: a paid (or founder-given) tier,
// the free trial, or — after the trial, with no plan — free.
export type EffectiveTier = PlanTier | 'trial' | 'free';

export const SHIPPER_TIERS: readonly ShipperTier[] = ['starter', 'growth', 'fleet'];
export const DRIVER_TIERS: readonly DriverTier[] = ['driver_new', 'driver_fleet', 'driver_pro'];
export const COMBINED_TIERS: readonly CombinedTier[] = ['dual_operator'];
export const PLAN_TIERS: readonly PlanTier[] = [...SHIPPER_TIERS, ...DRIVER_TIERS, ...COMBINED_TIERS];

export function isShipperTier(tier: PlanTier): tier is ShipperTier {
  return (SHIPPER_TIERS as readonly string[]).includes(tier);
}

export function isDriverTier(tier: PlanTier): tier is DriverTier {
  return (DRIVER_TIERS as readonly string[]).includes(tier);
}

export function isCombinedTier(tier: PlanTier): tier is CombinedTier {
  return (COMBINED_TIERS as readonly string[]).includes(tier);
}

// Which side(s) of the marketplace a company is on, from its capabilities.
export type CompanyKind = 'shipper' | 'carrier' | 'both' | 'none';

export function companyKind(capabilities: readonly string[]): CompanyKind {
  const ships = capabilities.includes('shipper');
  const carries = capabilities.includes('carrier');
  if (ships && carries) return 'both';
  if (ships) return 'shipper';
  if (carries) return 'carrier';
  return 'none';
}

// The plans a company may choose: shipper plans for a shipper, Driver plans
// for a carrier. For a company that does both it depends on the founder's
// "Dual Operator accounts" switch (Admin → Features): on, only the
// combined unlimited plan; off, every shipper and Driver plan, as before.
export function tiersFor(capabilities: readonly string[], dualOperatorOn: boolean): readonly PlanTier[] {
  switch (companyKind(capabilities)) {
    case 'both':
      return dualOperatorOn ? COMBINED_TIERS : [...SHIPPER_TIERS, ...DRIVER_TIERS];
    case 'shipper':
      return SHIPPER_TIERS;
    case 'carrier':
      return DRIVER_TIERS;
    default:
      return [];
  }
}

export const PLAN_LABELS: Readonly<Record<EffectiveTier, string>> = {
  free: 'Free',
  trial: 'Free trial',
  starter: 'Starter',
  growth: 'Growth',
  fleet: 'Fleet',
  driver_new: 'Driver New',
  driver_fleet: 'Driver Fleet',
  driver_pro: 'Driver Pro',
  dual_operator: 'Dual Operator Unlimited',
};

export const TRIAL_DAYS = 30;

// How many of something a company may do, per day or per calendar month.
// null = unlimited.
export interface Allowance {
  count: number;
  per: 'day' | 'month';
}

// Posting loads. Shipper plans buy a monthly allowance; with no plan (or
// only a Driver plan, which buys picking up, not posting) it is one a month.
export const POSTING_ALLOWANCE: Readonly<Record<EffectiveTier, Allowance | null>> = {
  free: { count: 1, per: 'month' },
  trial: null,
  starter: { count: 25, per: 'month' },
  growth: { count: 100, per: 'month' },
  fleet: null,
  driver_new: { count: 1, per: 'month' },
  driver_fleet: { count: 1, per: 'month' },
  driver_pro: { count: 1, per: 'month' },
  dual_operator: null,
};

// Picking up (accepting) loads. Driver New and Driver Fleet buy a monthly
// allowance; Driver Pro is unlimited. A shipper plan covers a company that also
// carries, the way it always has. With no plan it is one a month.
export const PICKUP_ALLOWANCE: Readonly<Record<EffectiveTier, Allowance | null>> = {
  free: { count: 1, per: 'month' },
  trial: null,
  starter: null,
  growth: null,
  fleet: null,
  driver_new: { count: 20, per: 'month' },
  driver_fleet: { count: 60, per: 'month' },
  driver_pro: null,
  dual_operator: null,
};

export function describeAllowance(allowance: Allowance | null, noun: string): string {
  if (allowance === null) return `Unlimited ${noun}s`;
  const what = allowance.count === 1 ? noun : `${noun}s`;
  return `${allowance.count} ${what} a ${allowance.per}`;
}

export const PLAN_LOOKUP_KEYS: Readonly<Record<PlanTier, string>> = {
  starter: 'mbh_starter_monthly',
  growth: 'mbh_growth_monthly',
  fleet: 'mbh_fleet_monthly',
  driver_new: 'mbh_driver_new_monthly',
  driver_fleet: 'mbh_driver_fleet_monthly',
  driver_pro: 'mbh_driver_pro_monthly',
  dual_operator: 'mbh_dual_operator_monthly',
};

// Before the Driver plan was split in two it was one tier, 'driver', on the
// price key mbh_driver_monthly. Anything still carrying either — a plan the
// founder gave, a price provisioned early — is read as Driver New, the
// tier it most nearly was.
const LEGACY_DRIVER_TIER = 'driver';
const LEGACY_DRIVER_LOOKUP_KEY = 'mbh_driver_monthly';

export function normalizeTier(tier: string | null | undefined): PlanTier | null {
  if (tier === LEGACY_DRIVER_TIER) return 'driver_new';
  return (PLAN_TIERS as readonly string[]).includes(tier ?? '') ? (tier as PlanTier) : null;
}

export function tierFromLookupKey(lookupKey: string | null | undefined): PlanTier | null {
  if (lookupKey === LEGACY_DRIVER_LOOKUP_KEY) return 'driver_new';
  const match = PLAN_TIERS.find((tier) => PLAN_LOOKUP_KEYS[tier] === lookupKey);
  return match ?? null;
}

// The plan a Stripe price belongs to. The lookup key travels with the plan's
// CURRENT price only: when the founder changes a price, the key moves to the
// new one and the old price keeps billing its existing subscribers untagged
// by key. Every price we make or adopt is also stamped metadata.mbh_tier,
// which never moves — so a subscriber on an older price keeps their plan.
export function tierFromPrice(
  price: { lookup_key?: string | null | undefined; metadata?: Record<string, string> | null | undefined } | null | undefined
): PlanTier | null {
  return tierFromLookupKey(price?.lookup_key) ?? normalizeTier(price?.metadata?.mbh_tier);
}

// Stripe's subscription statuses, verbatim.
export type SubscriptionStatus =
  | 'active'
  | 'trialing'
  | 'past_due'
  | 'canceled'
  | 'unpaid'
  | 'incomplete'
  | 'incomplete_expired'
  | 'paused';

export const SUBSCRIPTION_STATUSES: readonly SubscriptionStatus[] = [
  'active',
  'trialing',
  'past_due',
  'canceled',
  'unpaid',
  'incomplete',
  'incomplete_expired',
  'paused',
];

// past_due keeps the plan: Stripe is still retrying the card, and cutting a
// shipper off mid-dunning over a declined renewal punishes the wrong thing.
// When the retries run out Stripe moves it to unpaid or canceled, and that
// ends it.
export function isEntitledStatus(status: SubscriptionStatus | undefined): boolean {
  return status === 'active' || status === 'trialing' || status === 'past_due';
}

// The founder's hand on the scale: a plan given rather than bought (a pilot
// customer, a partner). It outranks whatever Stripe says while it lasts.
export interface PlanOverride {
  tier: PlanTier;
  note: string;
  setAt: string;
  // When the free plan ends. Absent or null: until the founder removes it.
  expiresAt?: string | null;
}

// How long the founder can give a plan for, in days. null = no end date.
export const FREE_PLAN_DAYS: readonly (number | null)[] = [7, 14, 30, null];

export function freePlanExpiry(setAtIso: string, days: number | null): string | null {
  return days === null ? null : new Date(Date.parse(setAtIso) + days * 86_400_000).toISOString();
}

// The override in force now, or null if there is none or it has run out —
// at which point the company falls back to what it pays for (or its trial,
// or free) without anyone having to remove it.
export function activeOverride(billing: TenantBilling | undefined, nowIso: string): PlanOverride | null {
  const override = billing?.override ?? null;
  if (override === null) return null;
  if (override.expiresAt != null && nowIso >= override.expiresAt) return null;
  const tier = normalizeTier(override.tier);
  return tier === null ? null : { ...override, tier };
}

// Held on the tenant doc as `billing`, so members read their own plan with
// the tenant read they already make. Written only by the system (from Stripe
// webhooks) and the founder (override) — never by a member.
export interface TenantBilling {
  stripeCustomerId?: string;
  stripeSubscriptionId?: string;
  tier?: PlanTier | null;
  status?: SubscriptionStatus;
  currentPeriodEnd?: string;
  cancelAtPeriodEnd?: boolean;
  updatedAt?: string;
  override?: PlanOverride | null;
  // The owner asked, in the app, to cancel at the end of the paid period (or
  // to keep the plan after all), and the drain has not yet had Stripe's answer.
  // Cleared when Stripe confirms; carries Stripe's refusal if it said no.
  change?: SubscriptionChange;
}

export interface SubscriptionChange {
  cancel: boolean; // true: stop at the end of the period; false: keep renewing
  requestedAt: string;
  error?: string;
}

// The renewal terms shown beside the pay button on Stripe's checkout page
// (each plan's payment link carries them), so nobody subscribes without
// seeing that it renews and how to stop it. The wording matches the app:
// "Cancel subscription" on the Billing page.
export function renewalTerms(price: Pick<LinkedPrice, 'pence' | 'interval' | 'intervalCount'>): string {
  const every = price.interval === null ? null : periodWords(price.interval, price.intervalCount);
  if (every === null) return '';
  return (
    `This subscription renews automatically at ${formatGbp(price.pence)} every ${every.period} until you cancel. ` +
    `Cancel at any time in MyBackHaul under Billing, Cancel subscription. ` +
    `Your plan then stays active until the end of the ${every.period} you have paid for, and you will not be charged again.`
  );
}

function periodWords(interval: string, count: number): { period: string } | null {
  const unit = interval === 'day' || interval === 'week' || interval === 'month' || interval === 'year' ? interval : null;
  if (unit === null) return null;
  return { period: count > 1 ? `${count} ${unit}s` : unit };
}

// When a company's free trial ends: TRIAL_DAYS after it was created, or the
// end stamped on it at sign-up if that is later. Taking the later of the two
// means lengthening the trial reaches companies already in theirs — a sign-up
// stamped with the old 14 days gets the full 30. null when neither is known,
// which means no trial.
export function trialEndsAt(tenant: PlanSubject): string | null {
  const created = Date.parse(tenant.createdAt ?? '');
  const fromCreated = Number.isNaN(created) ? null : new Date(created + TRIAL_DAYS * 86_400_000).toISOString();
  const stamped = tenant.trialEndsAt ?? null;
  if (fromCreated === null) return stamped;
  if (stamped === null) return fromCreated;
  return stamped > fromCreated ? stamped : fromCreated;
}

export function trialEndsAtFor(createdAtIso: string): string {
  return new Date(Date.parse(createdAtIso) + TRIAL_DAYS * 86_400_000).toISOString();
}

// What the company is entitled to now. In order: the founder's override, a
// subscription Stripe says is good, the free trial, then free.
export function effectivePlan(tenant: PlanSubject, nowIso: string): EffectiveTier {
  const billing = tenant.billing;
  const override = activeOverride(billing, nowIso);
  if (override !== null) return override.tier;
  const paid = normalizeTier(billing?.tier);
  if (paid !== null && isEntitledStatus(billing?.status)) return paid;
  const trialEnd = trialEndsAt(tenant);
  if (trialEnd !== null && nowIso < trialEnd) return 'trial';
  return 'free';
}

// Whole days left in the trial, rounded up, for "3 days left".
export function trialDaysLeft(tenant: PlanSubject, nowIso: string): number {
  const end = trialEndsAt(tenant);
  if (end === null) return 0;
  return Math.max(0, Math.ceil((Date.parse(end) - Date.parse(nowIso)) / 86_400_000));
}

// The first instant of the calendar month `now` falls in, UTC.
export function monthStartUtc(nowIso: string): string {
  const now = new Date(nowIso);
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
}

// Minutes the UK clock is ahead of UTC at `instant` (0 in winter, 60 in
// summer), from the platform's own time-zone data — no library needed.
function ukOffsetMinutes(instant: number): number {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    hourCycle: 'h23',
  }).formatToParts(new Date(instant));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? '0');
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'));
  return Math.round((asUtc - Math.floor(instant / 60_000) * 60_000) / 60_000);
}

// The first instant of today in the UK — when a daily allowance resets. The
// people using this are in UK yards, so "a day" is midnight to midnight on
// their clock, not on UTC's.
export function ukDayStart(nowIso: string): string {
  const now = Date.parse(nowIso);
  const local = new Date(now + ukOffsetMinutes(now) * 60_000);
  const midnightAsUtc = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
  // The offset at midnight itself, which differs from now's on the two days
  // a year the clocks change.
  return new Date(midnightAsUtc - ukOffsetMinutes(midnightAsUtc) * 60_000).toISOString();
}

// Where the current allowance period began, for counting against it.
export function allowancePeriodStart(allowance: Allowance, nowIso: string): string {
  return allowance.per === 'day' ? ukDayStart(nowIso) : monthStartUtc(nowIso);
}

export type AllowanceCheck = { ok: true } | { ok: false; message: string };

const PERIOD_WORDS: Record<Allowance['per'], string> = { day: 'today', month: 'this month' };

// Whether one more load may be posted, given how many have been posted in the
// current period. Said in the shipper's terms: how many, on which plan, and
// what to do about it.
// A company that both ships and carries has one plan to point at.
const COMBINED_NUDGE = 'Choose the Dual Operator Unlimited plan under Billing';

export function checkLoadAllowance(
  tier: EffectiveTier,
  postedInPeriod: number,
  capabilities: readonly string[] = ['shipper']
): AllowanceCheck {
  const allowance = POSTING_ALLOWANCE[tier];
  if (allowance === null || postedInPeriod < allowance.count) return { ok: true };
  const when = PERIOD_WORDS[allowance.per];
  if (companyKind(capabilities) === 'both' && (tier === 'free' || isDriverTier(tier as PlanTier))) {
    return {
      ok: false,
      message: `Without a plan you can post ${describeAllowance(allowance, 'load')}, and you have posted ${when}'s. ${COMBINED_NUDGE} for unlimited posting and pick-ups.`,
    };
  }
  if (tier === 'free' || tier === 'driver_new' || tier === 'driver_fleet' || tier === 'driver_pro') {
    return {
      ok: false,
      message: `Without a shipper plan you can post ${describeAllowance(allowance, 'load')}, and you have posted ${when}'s. Choose a shipper plan under Billing to post more.`,
    };
  }
  return {
    ok: false,
    message: `You've posted all ${allowance.count} loads in your ${PLAN_LABELS[tier]} plan ${when}. Upgrade under Billing to post more.`,
  };
}

// Whether one more load may be picked up, given how many the company has
// accepted in the current period. Says what to do next: choose a plan, move
// up a plan. Driver Pro is unlimited, so never reaches here.
export function checkAcceptAllowed(
  tier: EffectiveTier,
  acceptedInPeriod: number,
  capabilities: readonly string[] = ['carrier']
): AllowanceCheck {
  const allowance = PICKUP_ALLOWANCE[tier];
  if (allowance === null || acceptedInPeriod < allowance.count) return { ok: true };
  if (companyKind(capabilities) === 'both') {
    const used =
      tier === 'free'
        ? `Without a plan you can pick up ${describeAllowance(allowance, 'load')}, and you have picked up ${PERIOD_WORDS[allowance.per]}'s.`
        : `You've picked up all ${allowance.count} loads in your ${PLAN_LABELS[tier]} plan ${PERIOD_WORDS[allowance.per]}.`;
    return { ok: false, message: `${used} ${COMBINED_NUDGE} for unlimited posting and pick-ups.` };
  }
  if (tier === 'driver_new') {
    return {
      ok: false,
      message: `You've picked up all ${allowance.count} loads in your Driver New plan this month. Move up to Driver Fleet or Driver Pro under Billing to pick up more.`,
    };
  }
  if (tier === 'driver_fleet') {
    return {
      ok: false,
      message: `You've picked up all ${allowance.count} loads in your Driver Fleet plan this month. Move up to Driver Pro under Billing for unlimited pick-ups.`,
    };
  }
  return {
    ok: false,
    message: `Without a plan you can pick up ${describeAllowance(allowance, 'load')}, and you have picked up ${PERIOD_WORDS[allowance.per]}'s. Choose a Driver plan under Billing to pick up more.`,
  };
}

// Platform-wide billing settings, set by the founder from the back office.
// Nothing here is secret: payment links and the portal login page are public
// Stripe URLs. The webhook signing secret is NOT here — it never leaves the
// server's environment.
export interface BillingConfig {
  // Until the founder switches this on, allowances are shown but not
  // enforced — so shipping the code cannot lock out a shipper before Stripe
  // is set up and the links below exist.
  enforced: boolean;
  paymentLinks: Partial<Record<PlanTier, string>>;
  portalUrl: string;
  // Monthly price in pence for each tier, for display only — Stripe charges
  // what the Price says, this just saves a click to find out.
  monthlyPricePence: Partial<Record<PlanTier, number>>;
  updatedAt?: string;
}

// What Stripe says each plan's payment link sells. Prices are set in Stripe
// only, never in the app: when the founder saves a new link, or asks for a
// refresh, the drain reads the link's price from Stripe (never in their
// request) and records it here and as the plan's monthlyPricePence. One entry
// per plan: platformConfig/planPrices.
export type PlanPriceCheckStatus = 'checking' | 'done' | 'failed';

export interface PlanPriceCheck {
  link: string; // the payment link that was read
  status: PlanPriceCheckStatus;
  requestedAt: string;
  finishedAt?: string;
  pence?: number; // what the link sells, per month
  priceId?: string; // the Stripe price behind it
  lastError?: string; // why it could not be used
}

export type PlanPrices = Partial<Record<PlanTier, PlanPriceCheck>>;

// The price behind a payment link, as Stripe describes it.
export interface LinkedPrice {
  priceId: string;
  pence: number;
  currency: string;
  interval: string | null; // 'month' for a monthly subscription; null for a one-off
  intervalCount: number;
  // The plan the price is tagged with (lookup key, else metadata.mbh_tier):
  // how the webhook knows which plan a subscriber is on.
  tier: PlanTier | null;
  linkActive: boolean;
  // The product's name, as the link's line item shows it ("Growth",
  // "MyBackHaul Growth"): how an untagged price is matched to a plan when
  // links are filled in from Stripe.
  productName?: string;
}

// Which plan a price made in the Stripe Dashboard is for, from its product's
// name: the plan's name, with or without "MyBackHaul" in front. null when the
// name is not one.
export function tierFromProductName(name: string | undefined): PlanTier | null {
  if (name === undefined) return null;
  const clean = name.trim().toLowerCase().replace(/^mybackhaul\s+/, '').replace(/\s+plan$/, '');
  return PLAN_TIERS.find((t) => PLAN_LABELS[t].toLowerCase() === clean) ?? null;
}

// Every Stripe price the app has known as a plan's, so a subscription to it
// names its plan even when the price carries no tag: priceId -> plan. Added
// to whenever a plan's price is read, never taken from, so subscribers on an
// older price keep their plan. platformConfig/pricePlans.
export type PricePlans = Record<string, PlanTier>;

// A live payment link found at Stripe, for filling the plans' links in from
// Stripe rather than by hand.
export interface PlanLinkCandidate {
  url: string;
  created: number; // seconds since 1970, as Stripe gives it
  // Made for a plan by provisioning (metadata.mbh_tier on the link itself).
  madeFor: PlanTier | null;
  price: LinkedPrice;
}

// Each plan's link among those found: one whose price is the plan's, by its
// tag or else its product's name (tierFromProductName), and can be used
// (linkedPriceProblem), preferring one provisioning made for it, then the
// newest. A plan with none is left out.
export function choosePlanLinks(candidates: readonly PlanLinkCandidate[]): Partial<Record<PlanTier, PlanLinkCandidate>> {
  const chosen: Partial<Record<PlanTier, PlanLinkCandidate>> = {};
  for (const tier of PLAN_TIERS) {
    const usable = candidates.filter(
      (c) =>
        (c.price.tier ?? tierFromProductName(c.price.productName)) === tier && linkedPriceProblem(tier, c.price) === null
    );
    usable.sort((a, b) => Number(b.madeFor === tier) - Number(a.madeFor === tier) || b.created - a.created);
    const best = usable[0];
    if (best !== undefined) chosen[tier] = best;
  }
  return chosen;
}

// Where the last "fill links from Stripe" stands: platformConfig/linkImport.
export interface LinkImport {
  status: 'looking' | 'done' | 'failed';
  requestedAt: string;
  finishedAt?: string;
  found?: PlanTier[]; // plans whose link was filled in
  missing?: PlanTier[]; // plans with no usable live link at Stripe
  lastError?: string;
}

// Why a link's price cannot be a plan's, in the founder's terms; null when it
// can. A price with no plan tag is fine: pasting its link into a plan's row
// says which plan it is, and the app records that (PricePlans).
export function linkedPriceProblem(tier: PlanTier, price: LinkedPrice): string | null {
  if (!price.linkActive) return 'That payment link is switched off in Stripe.';
  if (price.interval === null) return 'That link takes a one-off payment, not a monthly subscription.';
  if (price.interval !== 'month' || price.intervalCount !== 1) return 'That link is not billed monthly.';
  if (price.currency !== 'gbp') return `That link charges in ${price.currency.toUpperCase()}, not pounds.`;
  if (price.tier !== null && price.tier !== tier) {
    return `That link sells the ${PLAN_LABELS[price.tier]} price, not ${PLAN_LABELS[tier]}.`;
  }
  return null;
}

export const DEFAULT_BILLING_CONFIG: BillingConfig = {
  enforced: false,
  paymentLinks: {},
  portalUrl: '',
  monthlyPricePence: {},
};

export function isStripePaymentLink(url: string): boolean {
  return /^https:\/\/buy\.stripe\.com\/[A-Za-z0-9_-]+$/.test(url);
}

export function isStripePortalUrl(url: string): boolean {
  return /^https:\/\/billing\.stripe\.com\/p\/login\/[A-Za-z0-9_-]+$/.test(url);
}

// MyBackHaul runs on Stripe's live mode only: mixing test and live made it
// too easy to paste a link that takes no real money, or a key that sees none
// of the real links. Stripe marks test-mode addresses and keys plainly.
export function isStripeTestModeUrl(url: string): boolean {
  return /^https:\/\/(buy\.stripe\.com|billing\.stripe\.com\/p\/login)\/test_/.test(url.trim());
}

export function isStripeLiveKey(key: string): boolean {
  return /^(sk|rk)_live_/.test(key);
}

export const STRIPE_LIVE_MODE_ONLY =
  'That is a test-mode link. MyBackHaul uses Stripe live mode only: copy the link with Test mode switched off.';

// A payment link only knows which company is paying if we tell it: Stripe
// carries client_reference_id through to checkout.session.completed, which is
// how the webhook ties the new subscription to this tenant.
export function paymentLinkFor(link: string, tenantId: string, email: string | null): string {
  const params = [`client_reference_id=${encodeURIComponent(tenantId)}`];
  if (email !== null && email !== '') params.push(`prefilled_email=${encodeURIComponent(email)}`);
  return `${link}?${params.join('&')}`;
}

// What a Stripe webhook means to us, once verified and parsed (the mapping
// lives in @mbh/wire). The payload of the system-only recordBillingEvent
// action. `createdAt` is Stripe's event time, used to drop a stale update
// that arrives after a newer one.
export type BillingEvent =
  | {
      kind: 'checkoutCompleted';
      eventId: string;
      createdAt: string;
      customerId: string;
      subscriptionId: string;
      tenantId: string;
    }
  | {
      kind: 'subscriptionChanged';
      eventId: string;
      createdAt: string;
      customerId: string;
      subscriptionId: string;
      status: SubscriptionStatus;
      // From the price's own tag (lookup key or metadata.mbh_tier); null when
      // it has none, and then the plan is looked up by priceId in the app's
      // own register of plan prices (platformConfig/pricePlans).
      tier: PlanTier | null;
      priceId?: string | null | undefined;
      currentPeriodEnd: string | null;
      cancelAtPeriodEnd: boolean;
    };
