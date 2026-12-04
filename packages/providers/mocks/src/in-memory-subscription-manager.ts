import { SubscriptionManagerError, type SubscriptionManager, type SubscriptionState } from '@mbh/provider-interfaces';

// Subscriptions held in memory, for the drain's tests and the emulators.
export class InMemorySubscriptionManager implements SubscriptionManager {
  readonly calls: string[] = [];
  private readonly subs = new Map<string, SubscriptionState>();
  private readonly fails: { message: string; recoverable: boolean }[] = [];

  set(subscriptionId: string, state: SubscriptionState): this {
    this.subs.set(subscriptionId, state);
    return this;
  }

  get(subscriptionId: string): SubscriptionState | undefined {
    return this.subs.get(subscriptionId);
  }

  // Each call fails the next request; several queue up.
  failOnce(message = 'scripted subscription failure', recoverable = true): this {
    this.fails.push({ message, recoverable });
    return this;
  }

  async setCancelAtPeriodEnd(subscriptionId: string, cancel: boolean): Promise<SubscriptionState> {
    this.calls.push(`${cancel ? 'cancel' : 'keep'}:${subscriptionId}`);
    const fail = this.fails.shift();
    if (fail !== undefined) {
      const { message, recoverable } = fail;
      throw new SubscriptionManagerError(message, recoverable);
    }
    const sub = this.subs.get(subscriptionId);
    if (sub === undefined || sub.status === 'canceled') {
      throw new SubscriptionManagerError(`No such subscription: ${subscriptionId}`, false);
    }
    const next = { ...sub, cancelAtPeriodEnd: cancel };
    this.subs.set(subscriptionId, next);
    return next;
  }

  async cancelNow(subscriptionId: string): Promise<void> {
    this.calls.push(`end:${subscriptionId}`);
    const fail = this.fails.shift();
    if (fail !== undefined) throw new SubscriptionManagerError(fail.message, fail.recoverable);
    const sub = this.subs.get(subscriptionId);
    if (sub !== undefined) this.subs.set(subscriptionId, { ...sub, status: 'canceled' });
  }
}
