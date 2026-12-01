import type { LinkedPrice } from '@mbh/domain';
import { PlanCatalogError, type PlanCatalog } from '@mbh/provider-interfaces';

// Scriptable in-memory PlanCatalog — the CI default. Answers with the price
// set for each link (setLink); an unknown link is refused for good, as Stripe
// would. `failOnce` forces one error (retryable unless told otherwise) so the
// drain's retry and give-up paths are testable.
export class InMemoryPlanCatalog implements PlanCatalog {
  readonly calls: string[] = [];
  private readonly links = new Map<string, LinkedPrice>();
  private fail: { message: string; recoverable: boolean } | null = null;

  setLink(url: string, price: LinkedPrice): this {
    this.links.set(url, price);
    return this;
  }

  failOnce(message = 'scripted catalog failure', recoverable = true): this {
    this.fail = { message, recoverable };
    return this;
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
