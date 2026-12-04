import { describe, expect, it } from 'vitest';
import { SubscriptionManagerError } from '@mbh/provider-interfaces';
import { StripeSubscriptions } from './stripe-subscriptions.js';
import { StripePlanCatalog } from './stripe-plan-catalog.js';
import type { StripeFetch } from './stripe-rest.js';

const END = 1_798_675_200; // 2026-12-31T00:00:00Z

describe('StripeSubscriptions', () => {
  it('sets cancel_at_period_end and reads back the period end from the item', async () => {
    const calls: { path: string; method: string; form?: Record<string, string> }[] = [];
    const stripe: StripeFetch = async (path, init) => {
      calls.push({ path, ...init });
      return { id: 'sub_1', status: 'active', cancel_at_period_end: true, items: { data: [{ current_period_end: END }] } };
    };
    const state = await new StripeSubscriptions(stripe).setCancelAtPeriodEnd('sub_1', true);
    expect(calls).toEqual([{ path: '/v1/subscriptions/sub_1', method: 'POST', form: { cancel_at_period_end: 'true' } }]);
    expect(state).toEqual({ status: 'active', cancelAtPeriodEnd: true, currentPeriodEnd: '2026-12-31T00:00:00.000Z' });
  });

  it('retries an outage but not a refusal', async () => {
    const failing = (status: number): StripeFetch => async () => {
      throw Object.assign(new Error(`Stripe failed (${status})`), { status });
    };
    for (const [status, recoverable] of [[503, true], [429, true], [400, false], [404, false]] as const) {
      const err = await new StripeSubscriptions(failing(status)).setCancelAtPeriodEnd('sub_1', true).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(SubscriptionManagerError);
      expect((err as SubscriptionManagerError).recoverable).toBe(recoverable);
    }
  });
});

describe('StripePlanCatalog.showRenewalTerms', () => {
  const linkWith = (message: string | null) => ({
    id: 'plink_1',
    url: 'https://buy.stripe.com/growth',
    active: true,
    custom_text: { submit: message === null ? null : { message } },
  });

  it('sets the message beside the pay button, and leaves a link that already says it alone', async () => {
    const posts: { path: string; form: Record<string, string> | undefined }[] = [];
    let link = linkWith(null);
    const stripe: StripeFetch = async (path, init) => {
      if (init.method === 'POST') {
        posts.push({ path, form: init.form });
        link = linkWith(init.form?.['custom_text[submit][message]'] ?? null);
        return link;
      }
      return { data: [link], has_more: false };
    };
    const catalog = new StripePlanCatalog(stripe);
    expect(await catalog.showRenewalTerms('https://buy.stripe.com/growth', 'Renews monthly.')).toBe('updated');
    expect(posts).toEqual([{ path: '/v1/payment_links/plink_1', form: { 'custom_text[submit][message]': 'Renews monthly.' } }]);
    expect(await catalog.showRenewalTerms('https://buy.stripe.com/growth', 'Renews monthly.')).toBe('unchanged');
    expect(posts).toHaveLength(1);
  });
});
