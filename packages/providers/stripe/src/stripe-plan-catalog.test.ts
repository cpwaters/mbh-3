import { describe, expect, it } from 'vitest';
import { PlanCatalogError } from '@mbh/provider-interfaces';
import { StripePlanCatalog } from './stripe-plan-catalog.js';
import type { StripeFetch } from './stripe-rest.js';

// A small fake of the Stripe endpoints a price read touches: payment links,
// a page at a time, and what each one sells. Anything but a GET is an error,
// so a read that tried to change something would fail loudly.
type Obj = Record<string, unknown>;

const price = (id: string, extra: Obj = {}): Obj => ({
  id,
  currency: 'gbp',
  unit_amount: 12_900,
  recurring: { interval: 'month', interval_count: 1 },
  lookup_key: null,
  metadata: {},
  ...extra,
});

function fakeStripe(
  links: { id: string; url: string; active?: boolean; price?: Obj; created?: number; metadata?: Obj }[],
  pageSize = 100
) {
  const gets: string[] = [];
  let status: number | null = null;
  const stripe: StripeFetch = async (path, { method }) => {
    if (method !== 'GET') throw new Error(`unexpected ${method} ${path}`);
    gets.push(path);
    if (status !== null) throw Object.assign(new Error(`Stripe GET ${path} failed (${status})`), { status });
    const items = /^\/v1\/payment_links\/([^/]+)\/line_items/.exec(path);
    if (items) {
      const link = links.find((l) => l.id === items[1]);
      return { data: link?.price !== undefined ? [{ price: link.price }] : [] };
    }
    if (path.startsWith('/v1/payment_links')) {
      const after = /starting_after=([^&]+)/.exec(path)?.[1];
      const start = after === undefined ? 0 : links.findIndex((l) => l.id === after) + 1;
      const page = links
        .slice(start, start + pageSize)
        .map((l) => ({ id: l.id, url: l.url, active: l.active ?? true, created: l.created ?? 0, metadata: l.metadata ?? {} }));
      return { data: page, has_more: start + pageSize < links.length };
    }
    throw new Error(`unexpected GET ${path}`);
  };
  return { stripe, gets, failWith: (s: number) => (status = s) };
}

describe('StripePlanCatalog — reading what a payment link sells', () => {
  it('finds the link by its address and describes its price, with the plan it is tagged with', async () => {
    const { stripe } = fakeStripe([
      { id: 'plink_1', url: 'https://buy.stripe.com/test_starter', price: price('price_s', { unit_amount: 4900, lookup_key: 'mbh_starter_monthly' }) },
      { id: 'plink_2', url: 'https://buy.stripe.com/test_growth', price: price('price_g', { metadata: { mbh_tier: 'growth' } }) },
    ]);
    const catalog = new StripePlanCatalog(stripe);

    await expect(catalog.priceForPaymentLink('https://buy.stripe.com/test_starter')).resolves.toEqual({
      priceId: 'price_s',
      pence: 4900,
      currency: 'gbp',
      interval: 'month',
      intervalCount: 1,
      tier: 'starter',
      linkActive: true,
    });
    // Tagged by metadata only (its lookup key moved on): still known.
    await expect(catalog.priceForPaymentLink('https://buy.stripe.com/test_growth')).resolves.toMatchObject({
      pence: 12_900,
      tier: 'growth',
    });
  });

  it('pages through the account’s links, and ignores a query string or trailing slash on the pasted address', async () => {
    const links = Array.from({ length: 5 }, (_, i) => ({
      id: `plink_${i}`,
      url: `https://buy.stripe.com/test_${i}`,
      price: price(`price_${i}`, { lookup_key: 'mbh_fleet_monthly', unit_amount: 1000 * (i + 1) }),
    }));
    const { stripe, gets } = fakeStripe(links, 2);
    const found = await new StripePlanCatalog(stripe).priceForPaymentLink('https://buy.stripe.com/test_4/?prefilled_email=x');
    expect(found).toMatchObject({ priceId: 'price_4', pence: 5000 });
    expect(gets.filter((g) => g.startsWith('/v1/payment_links?'))).toHaveLength(3);
  });

  it('describes a one-off price, a switched-off link and an untagged price, for the drain to judge', async () => {
    const { stripe } = fakeStripe([
      { id: 'plink_1', url: 'https://buy.stripe.com/once', price: price('price_once', { recurring: null }) },
      { id: 'plink_2', url: 'https://buy.stripe.com/off', active: false, price: price('price_off') },
    ]);
    const catalog = new StripePlanCatalog(stripe);
    await expect(catalog.priceForPaymentLink('https://buy.stripe.com/once')).resolves.toMatchObject({
      interval: null,
      tier: null,
    });
    await expect(catalog.priceForPaymentLink('https://buy.stripe.com/off')).resolves.toMatchObject({ linkActive: false });
  });

  it('refuses for good a link Stripe does not have, and leaves a Stripe outage to be retried', async () => {
    const fake = fakeStripe([]);
    const catalog = new StripePlanCatalog(fake.stripe);
    const missing = await catalog.priceForPaymentLink('https://buy.stripe.com/nope').catch((e: unknown) => e);
    expect(missing).toBeInstanceOf(PlanCatalogError);
    expect(missing).toMatchObject({ recoverable: false, message: expect.stringMatching(/no payment link/) });

    fake.failWith(503);
    await expect(catalog.priceForPaymentLink('https://buy.stripe.com/nope')).rejects.toMatchObject({ recoverable: true });
    fake.failWith(401);
    await expect(catalog.priceForPaymentLink('https://buy.stripe.com/nope')).rejects.toMatchObject({ recoverable: false });
  });
});

describe('StripePlanCatalog — every live link, for filling the plans in', () => {
  it('lists switched-on links with what each sells and the plan it was made for', async () => {
    const { stripe } = fakeStripe(
      [
        { id: 'plink_1', url: 'https://buy.stripe.com/a', created: 5, metadata: { mbh_tier: 'starter' }, price: price('price_a', { lookup_key: 'mbh_starter_monthly' }) },
        { id: 'plink_2', url: 'https://buy.stripe.com/b', created: 7, price: price('price_b', { metadata: { mbh_tier: 'growth' } }) },
        { id: 'plink_3', url: 'https://buy.stripe.com/empty' },
      ],
      2
    );
    const found = await new StripePlanCatalog(stripe).planLinks();
    expect(found).toEqual([
      { url: 'https://buy.stripe.com/a', created: 5, madeFor: 'starter', price: expect.objectContaining({ tier: 'starter' }) },
      { url: 'https://buy.stripe.com/b', created: 7, madeFor: null, price: expect.objectContaining({ tier: 'growth' }) },
    ]);
  });
});

