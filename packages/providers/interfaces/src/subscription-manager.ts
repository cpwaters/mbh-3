// Changes a company's subscription at the payment provider. Called only by
// the drain (never in a user's request), when an owner presses Cancel
// subscription or Keep my plan on the Billing page.
export interface SubscriptionState {
  status: string;
  cancelAtPeriodEnd: boolean;
  currentPeriodEnd: string | null; // ISO-8601 UTC
}

export interface SubscriptionManager {
  // true: stop at the end of the period already paid for; false: keep renewing.
  setCancelAtPeriodEnd(subscriptionId: string, cancel: boolean): Promise<SubscriptionState>;
}

export class SubscriptionManagerError extends Error {
  readonly recoverable: boolean;
  constructor(message: string, recoverable = true) {
    super(message);
    this.name = 'SubscriptionManagerError';
    this.recoverable = recoverable;
  }
}
