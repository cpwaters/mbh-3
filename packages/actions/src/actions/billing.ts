import { z } from 'zod';
import {
  AppError,
  PLAN_TIERS,
  SUBSCRIPTION_STATUSES,
  isStripePaymentLink,
  isStripePortalUrl,
  isStripeTestModeUrl,
  STRIPE_LIVE_MODE_ONLY,
  companyKind,
  resolveFeatureFlags,
  PLAN_LABELS,
  tiersFor,
  freePlanExpiry,
  type BillingEvent,
  type Member,
  type OutboxTask,
  type LinkImport,
  type PricePlans,
  type PlanPrices,
  type PlanTier,
  type SubscriptionStatus,
  type Tenant,
  type TenantBilling,
} from '@mbh/domain';
import {
  billingConfigDoc,
  billingCustomerDoc,
  featureFlagsDoc,
  linkImportDoc,
  memberDoc,
  pricePlansDoc,
  outboxTaskDoc,
  planPricesDoc,
  tenantDoc,
} from '@mbh/paths';
import type { ActionContext } from '../context.js';
import type { DocData, TransactionContext } from '@mbh/provider-interfaces';
import type { ActionHandler } from '../context.js';
import { requireFounder } from '../require-founder.js';
import { requireSystem } from '../require-system.js';
import { zodParse } from '../parse.js';

// Subscriptions: the record of what each company pays for.
//
// Stripe is the source of truth for money; this is our record of what it told
// us. It arrives ONLY as a verified webhook, recorded through the Action
// Layer as a system action — never written by the webhook route directly,
// never by a member, and never from a synchronous call to Stripe in a user's
// request (non-negotiables 2 and 6).

const tier = z.enum(PLAN_TIERS as [PlanTier, ...PlanTier[]]);
const status = z.enum(SUBSCRIPTION_STATUSES as [SubscriptionStatus, ...SubscriptionStatus[]]);

const billingEventSchema: z.ZodType<BillingEvent> = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('checkoutCompleted'),
    eventId: z.string().min(1),
    createdAt: z.string().min(1),
    customerId: z.string().min(1),
    subscriptionId: z.string().min(1),
    tenantId: z.string().min(1),
  }),
  z.object({
    kind: z.literal('subscriptionChanged'),
    eventId: z.string().min(1),
    createdAt: z.string().min(1),
    customerId: z.string().min(1),
    subscriptionId: z.string().min(1),
    status,
    tier: tier.nullable(),
    priceId: z.string().nullable().optional(),
    currentPeriodEnd: z.string().nullable(),
    cancelAtPeriodEnd: z.boolean(),
  }),
]);

// What we have accumulated about one Stripe customer. Stripe does not promise
// checkout.session.completed (which names the company) arrives before the
// subscription events (which name the plan), so both land here first and
// the company's plan is projected from this whenever both halves are known.
interface BillingCustomer {
  customerId: string;
  tenantId?: string;
  subscriptionId?: string;
  tier?: PlanTier | null;
  status?: SubscriptionStatus;
  currentPeriodEnd?: string | null;
  cancelAtPeriodEnd?: boolean;
  // Stripe's time on the newest subscription event applied, so an older one
  // delivered late cannot roll the plan back.
  subscriptionEventAt?: string;
}

function projectBilling(customer: BillingCustomer, existing: TenantBilling | undefined, now: string): TenantBilling {
  return {
    stripeCustomerId: customer.customerId,
    ...(customer.subscriptionId !== undefined ? { stripeSubscriptionId: customer.subscriptionId } : {}),
    tier: customer.tier ?? null,
    ...(customer.status !== undefined ? { status: customer.status } : {}),
    ...(customer.currentPeriodEnd != null ? { currentPeriodEnd: customer.currentPeriodEnd } : {}),
    cancelAtPeriodEnd: customer.cancelAtPeriodEnd ?? false,
    updatedAt: now,
    // The founder's override is theirs; a webhook never clears it.
    override: existing?.override ?? null,
    // An owner's cancel (or keep) request stays shown until Stripe reports the
    // state it asked for.
    ...(existing?.change !== undefined && existing.change.cancel !== (customer.cancelAtPeriodEnd ?? false)
      ? { change: existing.change }
      : {}),
  };
}

export interface RecordBillingEventResult extends DocData {
  applied: boolean;
  tenantId: string | null;
}

export const recordBillingEventHandler: ActionHandler<BillingEvent, RecordBillingEventResult> = {
  type: 'recordBillingEvent',
  // Keyed on Stripe's event id, so Stripe's redelivery of the same event is
  // answered from the idempotency marker instead of being applied twice.
  idempotent: true,
  parse: zodParse(billingEventSchema),
  async execute(tx, ctx, event) {
    requireSystem(ctx);

    const customerPath = billingCustomerDoc(event.customerId);
    // A price with no plan tag: the plan is whichever the app has known that
    // price as (recorded when the founder's link for the plan was read).
    const known =
      event.kind === 'subscriptionChanged' && event.tier === null && event.priceId != null
        ? (((await tx.get(pricePlansDoc())) as PricePlans | null)?.[event.priceId] ?? null)
        : null;
    const eventTier = event.kind === 'subscriptionChanged' ? (event.tier ?? known) : null;
    const existing = ((await tx.get(customerPath)) as unknown as BillingCustomer | null) ?? {
      customerId: event.customerId,
    };
    let next: BillingCustomer = { ...existing };
    let applied = true;

    if (event.kind === 'checkoutCompleted') {
      next = { ...next, tenantId: event.tenantId, subscriptionId: event.subscriptionId };
    } else if (existing.subscriptionEventAt !== undefined && event.createdAt < existing.subscriptionEventAt) {
      applied = false; // stale: a newer state is already recorded
    } else {
      next = {
        ...next,
        subscriptionId: event.subscriptionId,
        tier: eventTier,
        status: event.status,
        currentPeriodEnd: event.currentPeriodEnd,
        cancelAtPeriodEnd: event.cancelAtPeriodEnd,
        subscriptionEventAt: event.createdAt,
      };
    }

    // Reads before writes: the company, if this customer is tied to one yet.
    const tenantId = next.tenantId ?? null;
    const tenant = tenantId === null ? null : ((await tx.get(tenantDoc(tenantId))) as unknown as Tenant | null);
    if (tenantId !== null && tenant === null) {
      // client_reference_id named a company that does not exist. Record the
      // customer (so the money is traceable) but tie it to nothing.
      next = Object.fromEntries(Object.entries(next).filter(([key]) => key !== 'tenantId')) as unknown as BillingCustomer;
    }

    if (applied) {
      tx.write({ kind: 'set', path: customerPath, data: { ...next } as DocData });
      if (tenant !== null && tenantId !== null) {
        tx.write({
          kind: 'update',
          path: tenantDoc(tenantId),
          data: { billing: { ...projectBilling(next, tenant.billing, ctx.now) } as DocData },
        });
      }
    }

    return {
      result: { applied, tenantId: tenant !== null ? tenantId : null },
      auditDetail: {
        stripeEventId: event.eventId,
        kind: event.kind,
        customerId: event.customerId,
        applied,
        ...(tenant !== null && tenantId !== null ? { tenantId, companyName: tenant.name } : {}),
        ...(event.kind === 'subscriptionChanged'
          ? { tier: eventTier, status: event.status, ...(known !== null ? { tierFrom: 'pricePlans' } : {}) }
          : {}),
      },
    };
  },
};

const httpsUrlOrEmpty = (check: (url: string) => boolean, message: string) =>
  z
    .string()
    .trim()
    .refine((url) => url === '' || check(url), message)
    // Live mode only (see isStripeTestModeUrl).
    .refine((url) => !isStripeTestModeUrl(url), STRIPE_LIVE_MODE_ONLY);

const setBillingConfigSchema = z.object({
  enforced: z.boolean(),
  paymentLinks: z.object({
    starter: httpsUrlOrEmpty(isStripePaymentLink, 'That is not a Stripe payment link (https://buy.stripe.com/…).'),
    growth: httpsUrlOrEmpty(isStripePaymentLink, 'That is not a Stripe payment link (https://buy.stripe.com/…).'),
    fleet: httpsUrlOrEmpty(isStripePaymentLink, 'That is not a Stripe payment link (https://buy.stripe.com/…).'),
    // Optional so a client saved before the Driver plans existed still parses.
    driver_new: httpsUrlOrEmpty(isStripePaymentLink, 'That is not a Stripe payment link (https://buy.stripe.com/…).').optional(),
    driver_fleet: httpsUrlOrEmpty(isStripePaymentLink, 'That is not a Stripe payment link (https://buy.stripe.com/…).').optional(),
    driver_pro: httpsUrlOrEmpty(isStripePaymentLink, 'That is not a Stripe payment link (https://buy.stripe.com/…).').optional(),
    dual_operator: httpsUrlOrEmpty(isStripePaymentLink, 'That is not a Stripe payment link (https://buy.stripe.com/…).').optional(),
  }),
  portalUrl: httpsUrlOrEmpty(
    isStripePortalUrl,
    'That is not a Stripe customer portal link (https://billing.stripe.com/p/login/…).'
  ),
});

export type SetBillingConfigPayload = z.infer<typeof setBillingConfigSchema>;

export interface SetBillingConfigResult extends DocData {
  enforced: boolean;
}

// The founder's billing switchboard: the public Stripe links shippers are
// sent to, the prices shown beside them, and whether allowances bite yet.
export const setBillingConfigHandler: ActionHandler<SetBillingConfigPayload, SetBillingConfigResult> = {
  type: 'setBillingConfig',
  idempotent: true,
  parse: zodParse(setBillingConfigSchema),
  async execute(tx, ctx, payload) {
    requireFounder(ctx);
    // Switching enforcement on with nowhere to pay would lock shippers out
    // with no way back in.
    const links = Object.values(payload.paymentLinks).filter((l) => l !== undefined && l !== '');
    if (payload.enforced && links.length === 0) {
      throw new AppError(
        'invalid-payload',
        'Add at least one payment link before enforcing plans — otherwise a shipper at their limit has nowhere to pay.',
        { field: 'enforced' }
      );
    }
    const paymentLinks = Object.fromEntries(
      Object.entries(payload.paymentLinks)
        .map(([tier, l]) => [tier, (l ?? '').trim()])
        .filter(([, l]) => l !== '')
    ) as Partial<Record<PlanTier, string>>;

    // Reads first: what was there before, to see which links changed.
    const stored = (await tx.get(billingConfigDoc())) as {
      paymentLinks?: Partial<Record<PlanTier, string>>;
      monthlyPricePence?: Partial<Record<PlanTier, number>>;
    } | null;
    const prices = ((await tx.get(planPricesDoc())) as PlanPrices | null) ?? {};

    // A plan's price is whatever Stripe says its link sells, so a new link
    // means reading it afresh (the drain, never here), and a removed one
    // means no price. An unchanged link keeps the price already read.
    const monthlyPricePence: Partial<Record<PlanTier, number>> = { ...(stored?.monthlyPricePence ?? {}) };
    const nextPrices: PlanPrices = { ...prices };
    const toRead: PlanTier[] = [];
    for (const tier of PLAN_TIERS) {
      const before = stored?.paymentLinks?.[tier];
      const after = paymentLinks[tier];
      if (after === before) continue;
      delete monthlyPricePence[tier];
      if (after === undefined) delete nextPrices[tier];
      else toRead.push(tier);
    }
    for (const tier of toRead) {
      nextPrices[tier] = queuePriceRead(tx, ctx, tier, paymentLinks[tier] as string);
    }

    tx.write({
      kind: 'set',
      path: billingConfigDoc(),
      data: {
        enforced: payload.enforced,
        paymentLinks,
        portalUrl: payload.portalUrl,
        monthlyPricePence,
        updatedAt: ctx.now,
      } as DocData,
    });
    if (toRead.length > 0 || Object.keys(nextPrices).length !== Object.keys(prices).length) {
      tx.write({ kind: 'set', path: planPricesDoc(), data: { ...nextPrices } as DocData });
    }
    return {
      result: { enforced: payload.enforced },
      auditDetail: {
        enforced: payload.enforced,
        tiersWithLinks: Object.keys(paymentLinks),
        portalUrl: payload.portalUrl,
        ...(toRead.length > 0 ? { pricesToRead: toRead } : {}),
      },
    };
  },
};

const setCompanyPlanSchema = z.object({
  tenantId: z.string().min(1),
  // null removes the override, returning the company to whatever Stripe says.
  tier: tier.nullable(),
  note: z.string().trim().max(200).optional(),
  // How long the free plan lasts: 7, 14 or 30 days, or null for no end date.
  // Absent means no end date, as plans given before durations existed.
  days: z.union([z.literal(7), z.literal(14), z.literal(30)]).nullable().optional(),
});

export type SetCompanyPlanPayload = z.infer<typeof setCompanyPlanSchema>;

export interface SetCompanyPlanResult extends DocData {
  tenantId: string;
  tier: PlanTier | null;
}

async function readTenant(tx: TransactionContext, tenantId: string): Promise<Tenant> {
  const data = await tx.get(tenantDoc(tenantId));
  if (data === null) throw new AppError('not-found', 'That company no longer exists.');
  return data as unknown as Tenant;
}

// Give a company a plan without it paying (a pilot, a partner), or take that
// back. Recorded beside the Stripe state rather than over it, so removing the
// override returns the company to exactly what it pays for.
export const setCompanyPlanHandler: ActionHandler<SetCompanyPlanPayload, SetCompanyPlanResult> = {
  type: 'setCompanyPlan',
  idempotent: true,
  parse: zodParse(setCompanyPlanSchema),
  async execute(tx, ctx, payload) {
    requireFounder(ctx);
    const tenant = await readTenant(tx, payload.tenantId);
    // A plan has to be one the company can use: shipper plans for a company
    // that only posts, Driver plans for one that only carries, and for a
    // company that does both only the combined unlimited plan.
    const dualOperatorOn = resolveFeatureFlags(await tx.get(featureFlagsDoc())).dualOperator;
    if (payload.tier !== null && !tiersFor(tenant.capabilities, dualOperatorOn).includes(payload.tier)) {
      const kind = companyKind(tenant.capabilities);
      throw new AppError(
        'conflict',
        payload.tier === 'dual_operator' && !dualOperatorOn
          ? 'Dual Operator Unlimited is switched off. Turn on Dual Operator accounts under Features first.'
          : kind === 'both'
          ? `That company both ships and carries, so its plan is ${PLAN_LABELS.dual_operator}.`
          : kind === 'shipper'
            ? 'That company only posts loads, so it takes a shipper plan.'
            : kind === 'carrier'
              ? 'That company only carries loads, so it takes a Driver plan.'
              : 'That company neither posts nor carries loads yet.',
        { recoverable: false }
      );
    }
    const note = payload.note ?? '';
    const expiresAt = freePlanExpiry(ctx.now, payload.days ?? null);
    const override =
      payload.tier === null ? null : { tier: payload.tier, note, setAt: ctx.now, expiresAt };
    tx.write({
      kind: 'update',
      path: tenantDoc(payload.tenantId),
      data: { billing: { ...(tenant.billing ?? {}), override, updatedAt: ctx.now } as DocData },
    });
    return {
      result: { tenantId: payload.tenantId, tier: payload.tier },
      auditDetail: {
        tenantId: payload.tenantId,
        companyName: tenant.name,
        from: tenant.billing?.override?.tier ?? 'none',
        to: payload.tier ?? 'none',
        ...(note !== '' ? { note } : {}),
        ...(payload.tier !== null ? { until: expiresAt ?? 'no end date' } : {}),
      },
    };
  },
};

// Queue the drain to read what a plan's payment link sells at Stripe, and say
// so on its price check. The queue write happens here; the caller writes the
// returned check into platformConfig/planPrices with the others.
function queuePriceRead(tx: TransactionContext, ctx: ActionContext, tier: PlanTier, link: string) {
  const taskId = ctx.newId('task');
  const task: OutboxTask = {
    taskId,
    type: 'readPlanPrice',
    status: 'pending',
    tenantId: 'platform',
    tier,
    link,
    attempts: 0,
    createdAt: ctx.now,
  };
  tx.write({ kind: 'create', path: outboxTaskDoc(taskId), data: { ...task } });
  return { link, status: 'checking' as const, requestedAt: ctx.now };
}

const refreshPlanPricesSchema = z.object({});

export type RefreshPlanPricesPayload = z.infer<typeof refreshPlanPricesSchema>;

export interface RefreshPlanPricesResult extends DocData {
  tiers: PlanTier[];
}

// The founder changed a price in Stripe: read every plan's link again. Prices
// are set in Stripe only; this just looks. A plan already being read is left
// to finish.
export const refreshPlanPricesHandler: ActionHandler<RefreshPlanPricesPayload, RefreshPlanPricesResult> = {
  type: 'refreshPlanPrices',
  idempotent: true,
  parse: zodParse(refreshPlanPricesSchema),
  async execute(tx, ctx) {
    requireFounder(ctx);
    const config = (await tx.get(billingConfigDoc())) as { paymentLinks?: Partial<Record<PlanTier, string>> } | null;
    const prices = ((await tx.get(planPricesDoc())) as PlanPrices | null) ?? {};
    const tiers = PLAN_TIERS.filter((t) => {
      const link = config?.paymentLinks?.[t];
      return link !== undefined && link !== '' && prices[t]?.status !== 'checking';
    });
    if (tiers.length === 0) {
      throw new AppError('invalid-payload', 'There are no payment links to read prices from. Paste them and save first.');
    }
    const next: PlanPrices = { ...prices };
    for (const tier of tiers) next[tier] = queuePriceRead(tx, ctx, tier, config?.paymentLinks?.[tier] as string);
    tx.write({ kind: 'set', path: planPricesDoc(), data: { ...next } as DocData });
    return { result: { tiers }, auditDetail: { tiers } };
  },
};

const importPlanLinksSchema = z.object({});

export type ImportPlanLinksPayload = z.infer<typeof importPlanLinksSchema>;

export interface ImportPlanLinksResult extends DocData {
  taskId: string;
}

// "Fill links from Stripe": the drain looks through the account's live
// payment links and fills in each plan's, with its price (never here: a
// third-party call never happens in a request). Plans it finds no usable
// link for keep whatever they had.
export const importPlanLinksHandler: ActionHandler<ImportPlanLinksPayload, ImportPlanLinksResult> = {
  type: 'importPlanLinks',
  idempotent: true,
  parse: zodParse(importPlanLinksSchema),
  async execute(tx, ctx) {
    requireFounder(ctx);
    const current = (await tx.get(linkImportDoc())) as LinkImport | null;
    if (current?.status === 'looking') {
      throw new AppError('conflict', 'Already looking up your links in Stripe. Give it a minute.', { recoverable: true });
    }
    const taskId = ctx.newId('task');
    const task: OutboxTask = {
      taskId,
      type: 'importPlanLinks',
      status: 'pending',
      tenantId: 'platform',
      attempts: 0,
      createdAt: ctx.now,
    };
    tx.write({ kind: 'create', path: outboxTaskDoc(taskId), data: { ...task } });
    const looking: LinkImport = { status: 'looking', requestedAt: ctx.now };
    tx.write({ kind: 'set', path: linkImportDoc(), data: { ...looking } });
    return { result: { taskId }, auditDetail: { taskId } };
  },
};

// The Billing page's Cancel subscription, and Keep my plan to take it back.
// Only the company's owner. Cancelling stops the plan at the end of the
// period already paid for: the drain asks Stripe (changeSubscription), and
// until it has, the Billing page shows the request as on its way.
//
// Allowed for a suspended company too: being suspended must never stop
// anyone from stopping a payment.
const changeSubscriptionSchema = z.object({
  tenantId: z.string().min(1),
  cancel: z.boolean(),
});
export type ChangeSubscriptionPayload = z.infer<typeof changeSubscriptionSchema>;

export interface ChangeSubscriptionResult extends DocData {
  queued: boolean;
}

// How long a request waits on the drain before the owner may press again.
const CHANGE_RETRY_MS = 5 * 60 * 1000;

export const changeSubscriptionHandler: ActionHandler<ChangeSubscriptionPayload, ChangeSubscriptionResult> = {
  type: 'changeSubscription',
  idempotent: true,
  parse: zodParse(changeSubscriptionSchema),
  async execute(tx, ctx, payload) {
    const member = (await tx.get(memberDoc(payload.tenantId, ctx.actorId))) as unknown as Member | null;
    if (member === null || member.status !== 'active' || member.role !== 'owner') {
      throw new AppError('forbidden', 'Only your company’s owner can change its subscription.');
    }
    const tenant = (await tx.get(tenantDoc(payload.tenantId))) as unknown as Tenant | null;
    const billing = tenant?.billing;
    if (tenant === null || billing?.stripeSubscriptionId === undefined || billing.status === 'canceled') {
      throw new AppError('conflict', 'Your company has no subscription to cancel.', { recoverable: false });
    }
    const pending = billing.change;
    if (
      pending !== undefined &&
      pending.error === undefined &&
      Date.parse(ctx.now) - Date.parse(pending.requestedAt) < CHANGE_RETRY_MS
    ) {
      throw new AppError('conflict', 'Your last request is still on its way to Stripe. It usually takes under a minute.', {
        recoverable: true,
      });
    }
    if (payload.cancel && billing.cancelAtPeriodEnd === true) {
      throw new AppError('conflict', 'Your subscription is already cancelled.', { recoverable: false });
    }
    if (!payload.cancel && billing.cancelAtPeriodEnd !== true) {
      throw new AppError('conflict', 'Your subscription is not cancelled.', { recoverable: false });
    }

    const taskId = ctx.newId('task');
    const task: OutboxTask = {
      taskId,
      type: 'changeSubscription',
      status: 'pending',
      tenantId: payload.tenantId,
      cancel: payload.cancel,
      attempts: 0,
      createdAt: ctx.now,
    };
    tx.write({ kind: 'create', path: outboxTaskDoc(taskId), data: { ...task } });
    tx.write({
      kind: 'update',
      path: tenantDoc(payload.tenantId),
      data: { billing: { ...billing, change: { cancel: payload.cancel, requestedAt: ctx.now } } as DocData },
    });
    return {
      result: { queued: true },
      auditDetail: { tenantId: payload.tenantId, companyName: tenant.name, cancel: payload.cancel },
    };
  },
};
