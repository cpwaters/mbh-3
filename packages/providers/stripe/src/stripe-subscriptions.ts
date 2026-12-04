import { SubscriptionManagerError, type SubscriptionManager, type SubscriptionState } from '@mbh/provider-interfaces';
import type { StripeFetch } from './stripe-rest.js';

// Cancels a subscription at the end of its paid period, or takes the
// cancellation back, for the Billing page's Cancel subscription button; and
// ends one at once when its company closes with its only member's account.
export class StripeSubscriptions implements SubscriptionManager {
  constructor(private readonly stripe: StripeFetch) {}

  async setCancelAtPeriodEnd(subscriptionId: string, cancel: boolean): Promise<SubscriptionState> {
    try {
      const sub = await this.stripe(`/v1/subscriptions/${encodeURIComponent(subscriptionId)}`, {
        method: 'POST',
        form: { cancel_at_period_end: cancel ? 'true' : 'false' },
      });
      return stateOf(sub);
    } catch (err) {
      const status = (err as { status?: number }).status;
      // A 4xx other than rate limiting (an ended subscription, say) will fail
      // the same way next time.
      const recoverable = status === undefined || status === 429 || status >= 500;
      throw new SubscriptionManagerError(err instanceof Error ? err.message : String(err), recoverable);
    }
  }

  async cancelNow(subscriptionId: string): Promise<void> {
    try {
      // Stripe's defaults: no proration credit, no final invoice.
      await this.stripe(`/v1/subscriptions/${encodeURIComponent(subscriptionId)}`, { method: 'DELETE' });
    } catch (err) {
      if (isMissing(err)) return; // already gone
      const status = (err as { status?: number }).status;
      // Stripe refuses (400) to cancel a subscription that has already ended.
      if (status === 400 && /cancel(l)?ed/i.test(err instanceof Error ? err.message : '')) return;
      const recoverable = status === undefined || status === 429 || status >= 500;
      throw new SubscriptionManagerError(err instanceof Error ? err.message : String(err), recoverable);
    }
  }
}

export function isMissing(err: unknown): boolean {
  return (err as { status?: number }).status === 404;
}

function stateOf(sub: Record<string, unknown>): SubscriptionState {
  // The period end moved from the subscription onto its items in newer API
  // versions; either will do.
  const items = (sub.items as { data?: { current_period_end?: number }[] } | undefined)?.data ?? [];
  const end = typeof sub.current_period_end === 'number' ? sub.current_period_end : items[0]?.current_period_end;
  return {
    status: String(sub.status ?? ''),
    cancelAtPeriodEnd: sub.cancel_at_period_end === true,
    currentPeriodEnd: typeof end === 'number' ? new Date(end * 1000).toISOString() : null,
  };
}
