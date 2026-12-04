// Changes a company's subscription at the payment provider. Called only by
// the drain (never in a user's request): when an owner presses Cancel
// subscription or Keep my subscription on the Billing page, and when a company
// closes with its only member's account.
export interface SubscriptionState {
  status: string;
  cancelAtPeriodEnd: boolean;
  currentPeriodEnd: string | null; // ISO-8601 UTC
}

export interface SubscriptionManager {
  // true: stop at the end of the period already paid for; false: keep renewing.
  setCancelAtPeriodEnd(subscriptionId: string, cancel: boolean): Promise<SubscriptionState>;
  // Ends it now, with no refund for the rest of the period: for a company
  // closing because its only member deleted their account. A subscription
  // already ended counts as done.
  cancelNow(subscriptionId: string): Promise<void>;
}

export class SubscriptionManagerError extends Error {
  readonly recoverable: boolean;
  constructor(message: string, recoverable = true) {
    super(message);
    this.name = 'SubscriptionManagerError';
    this.recoverable = recoverable;
  }
}
