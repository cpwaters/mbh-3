import { MAX_OUTBOX_ATTEMPTS, type OutboxTask, type Tenant, type TenantBilling } from '@mbh/domain';
import { auditDoc, tenantDoc } from '@mbh/paths';
import type { DocData } from '@mbh/provider-interfaces';
import type { DrainDeps, ProcessOutcome } from './drain.js';

// An owner's Cancel subscription (or Keep my plan) on the Billing page, carried
// out at Stripe by the drain. Cancelling stops the plan at the end of the
// period already paid for, never sooner: the company keeps what it paid for,
// and is not charged again. Stripe's answer is recorded on the company at
// once; its webhook then confirms the same thing.
export async function processChangeSubscription(deps: DrainDeps, taskPath: string): Promise<ProcessOutcome> {
  const claim = await deps.store.runTransaction(async (tx) => {
    const task = (await tx.get(taskPath)) as (OutboxTask & Record<string, unknown>) | null;
    if (task === null || task.status !== 'pending') return null; // lost the race
    const tenant = (await tx.get(tenantDoc(task.tenantId))) as unknown as Tenant | null;
    tx.write({ kind: 'update', path: taskPath, data: { status: 'claimed', claimedAt: deps.now(), attempts: task.attempts + 1 } });
    return { task, tenant };
  });
  if (claim === null) return 'skipped';

  const { task, tenant } = claim;
  const attempts = task.attempts + 1;
  const cancel = task.cancel === true;
  const subscriptionId = tenant?.billing?.stripeSubscriptionId;

  if (tenant === null || subscriptionId === undefined) {
    await giveUp(deps, taskPath, 'The company has no subscription to change.');
    return 'failed';
  }
  if (deps.subscriptions === null) {
    await giveUp(
      deps,
      taskPath,
      'The server has no Stripe key yet (STRIPE_SECRET_KEY), so it cannot change subscriptions. See docs/runbooks/billing.md.'
    );
    return 'failed';
  }

  let state;
  try {
    state = await deps.subscriptions.setCancelAtPeriodEnd(subscriptionId, cancel);
  } catch (error) {
    const recoverable = (error as { recoverable?: boolean }).recoverable !== false;
    const message = error instanceof Error ? error.message : String(error);
    if (recoverable && attempts < MAX_OUTBOX_ATTEMPTS) {
      await deps.store.runTransaction(async (tx) => {
        const t = await tx.get(taskPath);
        if (t === null || t.status !== 'claimed') return;
        tx.write({ kind: 'update', path: taskPath, data: { status: 'pending', lastError: message } });
      });
      return 'retried';
    }
    await giveUp(deps, taskPath, message);
    return 'failed';
  }

  await deps.store.runTransaction(async (tx) => {
    const t = await tx.get(taskPath);
    if (t === null || t.status !== 'claimed') return;
    const current = (await tx.get(tenantDoc(task.tenantId))) as unknown as Tenant | null;
    if (current !== null) {
      const billing = current.billing ?? {};
      tx.write({
        kind: 'update',
        path: tenantDoc(task.tenantId),
        data: {
          billing: {
            ...withoutChange(billing),
            cancelAtPeriodEnd: state.cancelAtPeriodEnd,
            ...(state.currentPeriodEnd !== null ? { currentPeriodEnd: state.currentPeriodEnd } : {}),
            updatedAt: deps.now(),
          } as DocData,
        },
      });
    }
    tx.write({ kind: 'update', path: taskPath, data: { status: 'done' } });
    tx.write(
      auditOp(deps, 'changeSubscription', {
        tenantId: task.tenantId,
        ...(current !== null ? { companyName: current.name } : {}),
        cancel,
        ...(state.currentPeriodEnd !== null ? { currentPeriodEnd: state.currentPeriodEnd } : {}),
      })
    );
  });
  return 'changed';
}

function withoutChange(billing: TenantBilling): TenantBilling {
  const rest = { ...billing };
  delete rest.change;
  return rest;
}

// Failed for good: the task, and the request on the company, say why, so the
// Billing page can show it instead of waiting for ever.
async function giveUp(deps: DrainDeps, taskPath: string, lastError: string): Promise<void> {
  await deps.store.runTransaction(async (tx) => {
    const task = (await tx.get(taskPath)) as (OutboxTask & Record<string, unknown>) | null;
    if (task === null || task.status !== 'claimed') return;
    const tenant = (await tx.get(tenantDoc(task.tenantId))) as unknown as Tenant | null;
    tx.write({ kind: 'update', path: taskPath, data: { status: 'failed', lastError } });
    const change = tenant?.billing?.change;
    if (tenant !== null && change !== undefined) {
      tx.write({
        kind: 'update',
        path: tenantDoc(task.tenantId),
        data: { billing: { ...tenant.billing, change: { ...change, error: lastError } } as DocData },
      });
    }
    tx.write(auditOp(deps, 'changeSubscription.failed', { tenantId: task.tenantId, cancel: task.cancel === true, lastError }));
  });
}

function auditOp(deps: DrainDeps, action: string, detail: Record<string, unknown>) {
  const auditId = deps.newId('audit');
  return {
    kind: 'create' as const,
    path: auditDoc(auditId),
    data: { auditId, action, actorId: 'system', at: deps.now(), source: 'system', ...detail },
  };
}
