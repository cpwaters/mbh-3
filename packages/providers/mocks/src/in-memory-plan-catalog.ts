import type { LinkedPrice, PlanLinkCandidate, PlanTier } from '@mbh/domain';
import { PlanCatalogError, type PlanCatalog } from '@mbh/provider-interfaces';

// Scriptable in-memory PlanCatalog — the CI default. Answers with the price
// set for each link (setLink); an unknown link is refused for good, as Stripe
// would. `failOnce` forces one error (retryable unless told otherwise) so the
// drain's retry and give-up paths are testable.
export class InMemoryPlanCatalog implements PlanCatalog {
  readonly calls: string[] = [];
  private readonly links = new Map<string, LinkedPrice>();
  private fail: { message: string; recoverable: boolean } | null = null;

  private readonly made = new Map<string, { created: number; madeFor: PlanTier | null }>();

  setLink(url: string, price: LinkedPrice, made: { created?: number; madeFor?: PlanTier | null } = {}): this {
    this.links.set(url, price);
    this.made.set(url, { created: made.created ?? this.links.size, madeFor: made.madeFor ?? null });
    return this;
  }

  async planLinks(): Promise<PlanLinkCandidate[]> {
    this.calls.push('planLinks');
    if (this.fail !== null) {
      const { message, recoverable } = this.fail;
      this.fail = null;
      throw new PlanCatalogError(message, recoverable);
    }
    return [...this.links.entries()]
      .filter(([, price]) => price.linkActive)
      .map(([url, price]) => ({ url, price, created: this.made.get(url)?.created ?? 0, madeFor: this.made.get(url)?.madeFor ?? null }));
  }

  failOnce(message = 'scripted catalog failure', recoverable = true): this {
    this.fail = { message, recoverable };
    return this;
  }

  // The renewal terms each link shows beside its pay button.
  readonly terms = new Map<string, string>();

  async showRenewalTerms(url: string, terms: string): Promise<'updated' | 'unchanged'> {
    this.calls.push(`terms:${url}`);
    if (!this.links.has(url)) throw new PlanCatalogError(`Stripe has no payment link at ${url}.`, false);
    if (this.terms.get(url) === terms) return 'unchanged';
    this.terms.set(url, terms);
    return 'updated';
  }

  async priceForPaymentLink(url: string): Promise<LinkedPrice> {
    this.calls.push(url);
    if (this.fail !== null) {
      const { message, recoverable } = this.fail;
      this.fail = null;
      throw new PlanCatalogError(message, recoverable);
    }
    const price = this.links.get(url);
    if (price === undefined) throw new PlanCatalogError(`Stripe has no payment link at ${url}.`, false);
    return price;
  }
}
