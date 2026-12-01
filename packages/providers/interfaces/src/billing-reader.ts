import type { BillingConfig, LinkImport, PlanPrices, PlanSubject } from '@mbh/domain';

// What a company's Billing page needs: the platform's billing switchboard
// (any signed-in user), its own company's plan and trial (members of that
// company, via the tenant read rule), and how many loads it has posted since
// a given instant — the same count the server makes before allowing one more.
export interface BillingReader {
  billingConfig(): Promise<BillingConfig>;
  // Where each plan's last price change stands at Stripe (back office).
  planPrices(): Promise<PlanPrices>;
  // Where the last "fill links from Stripe" stands; null if never asked.
  linkImport(): Promise<LinkImport | null>;
  tenantPlan(tenantId: string): Promise<PlanSubject | null>;
  loadsPostedSince(tenantId: string, sinceIso: string): Promise<number>;
  // Loads the company has picked up (accepted) since a given instant — the
  // count the server makes against the free daily allowance.
  jobsAcceptedSince(tenantId: string, sinceIso: string): Promise<number>;
}
