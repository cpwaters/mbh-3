import { useEffect, useMemo, useState } from 'react';
import { genRequestId } from '@mbh/client';
import { useSearchParams } from 'react-router-dom';
import { Check, CreditCard, ExternalLink, Info } from 'lucide-react';
import {
  PICKUP_ALLOWANCE,
  PLAN_LABELS,
  POSTING_ALLOWANCE,
  TRIAL_DAYS,
  activeOverride,
  describeAllowance,
  effectivePlan,
  formatGbp,
  isCombinedTier,
  isShipperTier,
  monthStartUtc,
  tiersFor,
  ukDayStart,
  type Allowance,
  paymentLinkFor,
  trialDaysLeft,
  trialEndsAt,
  type BillingConfig,
  type PlanSubject,
  type PlanTier,
  type TenantBilling,
} from '@mbh/domain';
import { useApp } from './context';
import { useFeatureFlags } from '../components/useFeatureFlags';
import { getReader } from '../lib/reader';
import { dispatchAction } from '../lib/dispatch';
import { PAGE } from '../components/page-width';

// A company's plan: its free trial, what it is on, how much of its posting
// and pick-up allowances is used, and the way to change it. One page for both
// sides of the marketplace — a shipper sees the shipper plans, a driver sees
// the Driver plans. A company that does both sees only the combined Dual
// Operator Unlimited plan while the founder's "Dual Operator accounts"
// switch is on, and every shipper and Driver plan while it is off (tiersFor).
//
// Paying happens on Stripe's own pages (a payment link, the customer portal):
// this page never touches a card and never calls Stripe. The plan shown is
// what Stripe's webhook last told us.

const PLAN_BLURBS: Record<PlanTier, string> = {
  starter: 'For a shipper with the odd load to move.',
  growth: 'For a regular flow of backhauls every week.',
  fleet: 'Unlimited loads, for a shipper running at volume.',
  driver_new: 'For a driver new to backhauls, picking up the odd one each week.',
  driver_fleet: 'For a driver running backhauls most days.',
  driver_pro: 'Unlimited pick-ups, for a driver who backhauls every run.',
  dual_operator: 'For a company that ships and carries: post and pick up as many loads as you like.',
};

function whatItBuys(tier: PlanTier): string {
  if (isCombinedTier(tier)) return 'Unlimited loads posted and picked up';
  if (!isShipperTier(tier)) return describeAllowance(PICKUP_ALLOWANCE[tier], 'pick-up');
  return describeAllowance(POSTING_ALLOWANCE[tier], 'load');
}

// One allowance and how much of it is used in the current period.
function Meter({ label, used, allowance }: { label: string; used: number; allowance: Allowance }) {
  const full = used >= allowance.count;
  return (
    <div>
      <div className="flex items-baseline justify-between gap-3">
        <p className="text-sm text-gray-500">
          {label} {allowance.per === 'day' ? 'today' : 'this month'}
        </p>
        <p className="text-lg font-bold text-gray-900 tabular-nums">
          {used}
          <span className="text-gray-400 font-medium"> / {allowance.count}</span>
        </p>
      </div>
      <div className="mt-1 h-2 rounded-full bg-gray-100 overflow-hidden" aria-hidden="true">
        <div
          className={`h-full ${full ? 'bg-red-500' : 'bg-blue-600'}`}
          style={{ width: `${Math.min(100, (used / allowance.count) * 100)}%` }}
        />
      </div>
      {full && (
        <p className="text-xs text-gray-500 mt-1">
          {allowance.per === 'day' ? 'Resets at midnight.' : 'Resets on the 1st of the month.'}
        </p>
      )}
    </div>
  );
}

function formatDay(iso: string | undefined | null): string {
  if (iso === undefined || iso === null) return '';
  return new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
}

// Cancel subscription, for the company's owner. Cancelling stops the plan at
// the end of the period already paid for: nothing more is charged, and the
// company keeps its plan until then. The server asks Stripe within a minute
// (changeSubscription); until it has, this says the request is on its way.
function CancelSubscription({
  billing,
  planLabel,
  onChanged,
}: {
  billing: TenantBilling;
  planLabel: string;
  onChanged: () => void;
}) {
  const app = useApp();
  const tenantId = app.selected?.tenantId ?? '';
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ends = formatDay(billing.currentPeriodEnd);
  const pending = billing.change !== undefined && billing.change.error === undefined ? billing.change : null;
  const refused = billing.change?.error ?? null;

  async function send(cancel: boolean) {
    setBusy(true);
    setError(null);
    const res = await dispatchAction(app.auth.getIdToken, 'changeSubscription', { tenantId, cancel }, genRequestId());
    setBusy(false);
    if (!res.ok) {
      setError(res.error.message);
      return;
    }
    setConfirming(false);
    onChanged();
  }

  if (pending !== null) {
    return (
      <p role="status" className="mt-4 text-sm text-gray-700">
        {pending.cancel ? 'Cancelling your subscription' : 'Keeping your subscription'} with Stripe. This usually takes
        under a minute.
      </p>
    );
  }

  return (
    <div className="mt-4 space-y-3">
      {refused !== null && (
        <p role="alert" className="text-sm text-red-700">
          Stripe did not make the change: {refused} Try again, or contact MyBackHaul.
        </p>
      )}
      {error !== null && (
        <p role="alert" className="text-sm text-red-700">
          {error}
        </p>
      )}
      {billing.cancelAtPeriodEnd === true ? (
        <button
          type="button"
          disabled={busy}
          onClick={() => void send(false)}
          className="inline-flex items-center gap-2 px-4 py-2 bg-blue-600 text-white rounded-lg font-medium hover:bg-blue-700 disabled:opacity-60"
        >
          Keep my subscription
        </button>
      ) : confirming ? (
        <div className="p-4 rounded-lg border border-red-200 bg-red-50 space-y-3">
          <p className="text-sm text-gray-800">
            Your {planLabel} plan stays active{ends !== '' ? ` until ${ends}` : ' until the end of the period you have paid for'}.
            After that you will not be charged again, and your company goes back to the free allowance. You can change your
            mind any time before then.
          </p>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => void send(true)}
              className="px-4 py-2 bg-red-600 text-white rounded-lg font-medium hover:bg-red-700 disabled:opacity-60"
            >
              Yes, cancel my subscription
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => setConfirming(false)}
              className="px-4 py-2 border border-gray-300 text-gray-700 rounded-lg font-medium hover:bg-white"
            >
              Keep it
            </button>
          </div>
        </div>
      ) : (
        <button
          type="button"
          onClick={() => setConfirming(true)}
          className="px-4 py-2 border border-gray-300 text-gray-700 rounded-lg font-medium hover:bg-gray-50"
        >
          Cancel subscription
        </button>
      )}
    </div>
  );
}

type State =
  | { kind: 'loading' }
  | { kind: 'error' }
  | {
      kind: 'ready';
      config: BillingConfig;
      plan: PlanSubject;
      postedToday: number;
      postedThisMonth: number;
      pickedUpToday: number;
      pickedUpThisMonth: number;
    };

export default function Billing() {
  const app = useApp();
  const [params] = useSearchParams();
  const tenantId = app.selected?.tenantId;
  const isOwner = app.selected?.role === 'owner';
  const ships = app.selected?.capabilities.includes('shipper') ?? false;
  const carries = app.selected?.capabilities.includes('carrier') ?? false;
  const [state, setState] = useState<State>({ kind: 'loading' });
  // Bumped to read the plan again: after a cancel request, and while one is
  // on its way to Stripe.
  const [version, setVersion] = useState(0);
  const { flags, loading: flagsLoading } = useFeatureFlags();
  // A company that does both, with the combined plan switched on.
  const combined = ships && carries && flags.dualOperator;

  useEffect(() => {
    if (tenantId === undefined) return;
    let cancelled = false;
    const reader = getReader();
    const nowIso = new Date().toISOString();
    // Both periods are read up front, since which one applies depends on the
    // plan this same read returns.
    Promise.all([
      reader.billingConfig(),
      reader.tenantPlan(tenantId),
      reader.loadsPostedSince(tenantId, ukDayStart(nowIso)),
      reader.loadsPostedSince(tenantId, monthStartUtc(nowIso)),
      carries ? reader.jobsAcceptedSince(tenantId, ukDayStart(nowIso)) : Promise.resolve(0),
      carries ? reader.jobsAcceptedSince(tenantId, monthStartUtc(nowIso)) : Promise.resolve(0),
    ])
      .then(([config, plan, postedToday, postedThisMonth, pickedUpToday, pickedUpThisMonth]) => {
        if (!cancelled) {
          setState({
            kind: 'ready',
            config,
            plan: plan ?? {},
            postedToday,
            postedThisMonth,
            pickedUpToday,
            pickedUpThisMonth,
          });
        }
      })
      .catch(() => {
        if (!cancelled) setState({ kind: 'error' });
      });
    return () => {
      cancelled = true;
    };
  }, [tenantId, carries, version]);

  const waitingOnStripe =
    state.kind === 'ready' && state.plan.billing?.change !== undefined && state.plan.billing.change.error === undefined;
  useEffect(() => {
    if (!waitingOnStripe) return;
    const timer = setTimeout(() => setVersion((v) => v + 1), 10_000);
    return () => clearTimeout(timer);
  }, [waitingOnStripe, version]);

  const now = new Date().toISOString();
  const email = app.auth.session?.email ?? null;
  const plan = state.kind === 'ready' ? state.plan : {};
  const billing = plan.billing;
  const tier = effectivePlan(plan, now);
  const gift = activeOverride(billing, now);
  const posting = POSTING_ALLOWANCE[tier];
  const pickup = PICKUP_ALLOWANCE[tier];
  const tiers = tiersFor(app.selected?.capabilities ?? [], flags.dualOperator);

  const portalHref = useMemo(() => {
    if (state.kind !== 'ready' || state.config.portalUrl === '') return null;
    return email !== null ? `${state.config.portalUrl}?prefilled_email=${encodeURIComponent(email)}` : state.config.portalUrl;
  }, [state, email]);

  const subscribed =
    billing?.stripeSubscriptionId !== undefined && billing.status !== undefined && billing.status !== 'canceled';

  return (
    <div className={`${PAGE} space-y-6`}>
      <div>
        <h1 className="text-3xl font-bold text-gray-900 mb-2">Billing</h1>
        <p className="text-gray-600">
          Every account starts with a {TRIAL_DAYS}-day free trial. After it, without a plan you can{' '}
          {combined
            ? `post one load and pick up one load a month — the ${PLAN_LABELS.dual_operator} plan lifts both`
            : ships && carries
              ? 'post one load and pick up one load a month — a shipper plan lets you post more, and a Driver plan lets you pick up more'
              : ships
                ? 'post one load a month — a shipper plan lets you post more'
                : 'pick up one load a month — a Driver plan lets you pick up more'}
          .
        </p>
      </div>

      {params.get('checkout') === 'done' && (
        <div role="status" className="p-4 bg-emerald-50 border border-emerald-200 rounded-lg text-emerald-800">
          Thanks — payment received by Stripe. Your new plan appears here as soon as Stripe confirms it, usually within a
          minute. Refresh if it has not yet.
        </div>
      )}

      {state.kind === 'loading' && <p className="text-gray-600">Loading your plan…</p>}
      {state.kind === 'error' && (
        <div role="alert" className="p-4 bg-red-50 border border-red-200 rounded-lg text-red-800">
          Could not read your plan. Try again.
        </div>
      )}

      {state.kind === 'ready' && !flagsLoading && (
        <>
          <section className="bg-white rounded-2xl shadow-md border border-gray-100 p-6">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <p className="text-sm text-gray-500">Your plan</p>
                <p className="text-2xl font-bold text-gray-900">{PLAN_LABELS[tier]}</p>
                <p className="text-sm text-gray-600 mt-1">
                  {gift !== null ? (
                    <>
                      Provided by MyBackHaul
                      {gift.expiresAt != null ? ` until ${formatDay(gift.expiresAt)}` : ''}
                      {gift.note ? ` — ${gift.note}` : ''}.
                    </>
                  ) : tier === 'trial' ? (
                    <>
                      Ends on {formatDay(trialEndsAt(plan))} — {trialDaysLeft(plan, now)} day
                      {trialDaysLeft(plan, now) === 1 ? '' : 's'} left. Choose a plan any time before then to carry on
                      without a break.
                    </>
                  ) : billing?.status === 'past_due' ? (
                    <span className="text-amber-700">
                      Your last payment did not go through. Stripe is retrying — update your card to keep your plan.
                    </span>
                  ) : billing?.cancelAtPeriodEnd && billing.currentPeriodEnd ? (
                    <>Ends on {formatDay(billing.currentPeriodEnd)}.</>
                  ) : tier !== 'free' && billing?.currentPeriodEnd ? (
                    <>Renews on {formatDay(billing.currentPeriodEnd)}.</>
                  ) : (
                    <>Your free trial has ended — you are on the free allowance.</>
                  )}
                </p>
              </div>
            </div>
            {((ships && posting !== null) || (carries && pickup !== null)) && (
              <div className="mt-4 grid sm:grid-cols-2 gap-4">
                {ships && posting !== null && (
                  <Meter
                    label="Loads posted"
                    used={posting.per === 'day' ? state.postedToday : state.postedThisMonth}
                    allowance={posting}
                  />
                )}
                {carries && pickup !== null && (
                  <Meter
                    label="Loads picked up"
                    used={pickup.per === 'day' ? state.pickedUpToday : state.pickedUpThisMonth}
                    allowance={pickup}
                  />
                )}
              </div>
            )}
            {!state.config.enforced && (
              <p className="mt-4 text-sm text-gray-600 inline-flex items-start gap-2">
                <Info className="w-4 h-4 mt-0.5 shrink-0 text-blue-600" />
                Plans are not being enforced yet, so nothing is limited for now.
              </p>
            )}
            {portalHref !== null && billing?.stripeCustomerId !== undefined && isOwner && (
              <a
                href={portalHref}
                target="_blank"
                rel="noopener noreferrer"
                className="mt-4 inline-flex items-center gap-2 px-4 py-2 border border-gray-300 text-gray-700 rounded-lg font-medium hover:bg-gray-50"
              >
                <CreditCard className="w-4 h-4" />
                Manage subscription, card and invoices
                <ExternalLink className="w-3.5 h-3.5" />
              </a>
            )}
            {subscribed && isOwner && billing !== undefined && (
              <CancelSubscription billing={billing} planLabel={PLAN_LABELS[tier]} onChanged={() => setVersion((v) => v + 1)} />
            )}
          </section>

          <section>
            <h2 className="text-xl font-bold text-gray-900 mb-3">Plans</h2>
            <div className={`grid gap-4 ${tiers.length > 1 ? 'md:grid-cols-3' : 'md:grid-cols-2'}`}>
              {tiers.map((option) => {
                const link = state.config.paymentLinks[option];
                const price = state.config.monthlyPricePence[option];
                const current = tier === option;
                return (
                  <div
                    key={option}
                    className={`bg-white rounded-2xl shadow-md border p-5 flex flex-col ${current ? 'border-blue-500' : 'border-gray-100'}`}
                  >
                    <h3 className="text-lg font-bold text-gray-900">{PLAN_LABELS[option]}</h3>
                    <p className="text-2xl font-bold text-gray-900 mt-1">
                      {price !== undefined ? (
                        <>
                          {formatGbp(price)}
                          <span className="text-sm font-medium text-gray-500"> / month</span>
                          <span className="block text-xs font-normal text-gray-500 mt-0.5">
                            Renews monthly until you cancel. Cancel any time here.
                          </span>
                        </>
                      ) : (
                        <span className="text-base text-gray-500">Price on request</span>
                      )}
                    </p>
                    <p className="text-sm font-medium text-gray-800 mt-2">{whatItBuys(option)}</p>
                    <p className="text-sm text-gray-600 mt-1 flex-1">{PLAN_BLURBS[option]}</p>
                    <div className="mt-4">
                      {current ? (
                        <span className="inline-flex items-center gap-1.5 text-blue-700 font-medium">
                          <Check className="w-4 h-4" /> Your plan
                        </span>
                      ) : link === undefined ? (
                        <span className="text-sm text-gray-500">Opening soon</span>
                      ) : !isOwner ? (
                        <span className="text-sm text-gray-500">Ask your company’s owner to change plan</span>
                      ) : subscribed && portalHref !== null ? (
                        // Already subscribed: changing plan happens in the
                        // portal, so the old subscription is replaced rather
                        // than a second one started beside it.
                        <a
                          href={portalHref}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-2 bg-blue-600 text-white px-4 py-2 rounded-lg font-medium hover:bg-blue-700"
                        >
                          Switch to {PLAN_LABELS[option]}
                          <ExternalLink className="w-3.5 h-3.5" />
                        </a>
                      ) : (
                        <a
                          href={paymentLinkFor(link, tenantId ?? '', email)}
                          className="inline-flex items-center gap-2 bg-blue-600 text-white px-4 py-2 rounded-lg font-medium hover:bg-blue-700"
                        >
                          Choose {PLAN_LABELS[option]}
                        </a>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
            <p className="text-sm text-gray-500 mt-3">
              {combined
                ? `Without a plan you can post ${describeAllowance(POSTING_ALLOWANCE.free, 'load')} and pick up ${describeAllowance(PICKUP_ALLOWANCE.free, 'load')}. `
                : null}
              {ships && !combined && `Without a shipper plan you can post ${describeAllowance(POSTING_ALLOWANCE.free, 'load')}. `}
              {carries && !combined && `Without a Driver plan you can pick up ${describeAllowance(PICKUP_ALLOWANCE.free, 'load')}. `}
              Payment is taken by Stripe; we never see your card.
            </p>
          </section>
        </>
      )}
    </div>
  );
}
