import { normalizeTier, tierFromLookupKey, type LinkedPrice } from '@mbh/domain';
import { PlanCatalogError, type PlanCatalog } from '@mbh/provider-interfaces';
import type { StripeFetch } from './stripe-rest.js';

// Reads, for the drain, what a payment link sells at Stripe: the price's
// amount, currency and billing period, and the plan it is tagged with. Prices
// are set in Stripe by the founder; nothing here writes to Stripe.
//
// Stripe finds a payment link by its id, not its address, so the account's
// links are listed (a page at a time) and the one with the pasted address
// picked out.
type Obj = Record<string, unknown>;
type List = { data: Obj[]; has_more?: boolean };

const MAX_PAGES = 20; // 2,000 links: far more than a plan catalogue needs

function sameLink(a: string, b: string): boolean {
  const clean = (url: string) => url.trim().replace(/[?#].*$/, '').replace(/\/+$/, '');
  return clean(a) === clean(b);
}

export class StripePlanCatalog implements PlanCatalog {
  constructor(private readonly stripe: StripeFetch) {}

  async priceForPaymentLink(url: string): Promise<LinkedPrice> {
    try {
      return await this.read(url);
    } catch (err) {
      if (err instanceof PlanCatalogError) throw err;
      const status = (err as { status?: number }).status;
      // A 4xx other than rate limiting will fail the same way next time.
      const recoverable = status === undefined || status === 429 || status >= 500;
      throw new PlanCatalogError(err instanceof Error ? err.message : String(err), recoverable);
    }
  }

  private async read(url: string): Promise<LinkedPrice> {
    const link = await this.findLink(url);
    if (link === undefined) {
      throw new PlanCatalogError(
        `Stripe has no payment link at ${url}. Check it was copied from the same Stripe account (test or live) as the server's key.`,
        false
      );
    }
    const items = (await this.stripe(`/v1/payment_links/${String(link.id)}/line_items?limit=10`, { method: 'GET' })) as List;
    const price = items.data[0]?.price as Obj | undefined;
    if (price === undefined || typeof price !== 'object') {
      throw new PlanCatalogError('That payment link sells nothing Stripe can describe.', false);
    }
    const recurring = price.recurring as { interval?: string; interval_count?: number } | null | undefined;
    const meta = (price.metadata as Record<string, string> | null | undefined) ?? {};
    return {
      priceId: String(price.id),
      pence: typeof price.unit_amount === 'number' ? price.unit_amount : 0,
      currency: String(price.currency ?? ''),
      interval: recurring?.interval ?? null,
      intervalCount: recurring?.interval_count ?? 1,
      tier: tierFromLookupKey(price.lookup_key as string | null | undefined) ?? normalizeTier(meta.mbh_tier),
      linkActive: link.active !== false,
    };
  }

  private async findLink(url: string): Promise<Obj | undefined> {
    let after: string | undefined;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const list = (await this.stripe(
        `/v1/payment_links?limit=100${after !== undefined ? `&starting_after=${after}` : ''}`,
        { method: 'GET' }
      )) as List;
      const match = list.data.find((l) => typeof l.url === 'string' && sameLink(l.url, url));
      if (match !== undefined) return match;
      if (list.has_more !== true || list.data.length === 0) return undefined;
      after = String(list.data[list.data.length - 1]?.id);
    }
    return undefined;
  }
}
