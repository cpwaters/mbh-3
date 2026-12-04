import type { LinkedPrice, PlanLinkCandidate } from '@mbh/domain';

// Reads what a plan's payment link sells at the payment provider. Prices are
// set there, never from the app. The one thing written is the renewal terms
// shown beside the link's pay button. Called only by the drain
// (never in a user's request), when the founder saves a new link or asks for
// a refresh in the back office.
export interface PlanCatalog {
  priceForPaymentLink(url: string): Promise<LinkedPrice>;
  // Every switched-on payment link in the account, with what it sells.
  planLinks(): Promise<PlanLinkCandidate[]>;
  // Shows `terms` beside the pay button on the link's checkout page. Leaves
  // the link alone when it already says exactly that.
  showRenewalTerms(url: string, terms: string): Promise<'updated' | 'unchanged'>;
}

export class PlanCatalogError extends Error {
  readonly recoverable: boolean;
  constructor(message: string, recoverable = true) {
    super(message);
    this.name = 'PlanCatalogError';
    this.recoverable = recoverable;
  }
}
