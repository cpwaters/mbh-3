import { z } from 'zod';
import {
  AppError,
  ACTIVE_JOB_STATUSES,
  DELETE_ACCOUNT_CONFIRMATION,
  type Job,
  type Member,
  type OutboxTask,
  type Tenant,
  type UserProfile,
} from '@mbh/domain';
import { jobsCollection, memberDoc, membersCollection, outboxTaskDoc, tenantsCollection, userProfileDoc } from '@mbh/paths';
import type { DocData, TransactionContext } from '@mbh/provider-interfaces';
import type { ActionHandler } from '../context.js';
import { zodParse } from '../parse.js';

// Delete my account (packages/domain/src/account-deletion.ts). Ends the
// person's access at once (every membership disabled) and queues the erasure
// for the drain, which also deletes their login and, for a company closing
// with them, stops its subscription at Stripe.
//
// Refused, saying what to do first, while:
//   - they are driving a job not yet delivered;
//   - they are the only owner of a company that has other members (someone
//     else must be made owner, so the company is not left without one);
//   - a company that would close with them has a job not yet delivered.

const deleteAccountSchema = z.object({
  confirm: z.literal(DELETE_ACCOUNT_CONFIRMATION, {
    errorMap: () => ({ message: `Type ${DELETE_ACCOUNT_CONFIRMATION} to confirm.` }),
  }),
});
export type DeleteAccountPayload = z.infer<typeof deleteAccountSchema>;

export interface DeleteAccountResult extends DocData {
  closing: string[]; // the companies that close with the account
}

interface Membership {
  tenant: Tenant;
  member: Member;
}

// Every company the person belongs to. The store has no cross-company query,
// so each company is looked at; deleting an account is rare enough for that.
async function membershipsOf(tx: TransactionContext, actorId: string): Promise<Membership[]> {
  const tenants = await tx.query({ collection: tenantsCollection() });
  const found: Membership[] = [];
  for (const row of tenants) {
    const tenant = row.data as unknown as Tenant;
    const member = (await tx.get(memberDoc(tenant.tenantId, actorId))) as unknown as Member | null;
    if (member !== null) found.push({ tenant, member });
  }
  return found;
}

async function hasActiveJob(tx: TransactionContext, field: 'driverActorId' | 'carrierTenantId' | 'shipperTenantId', value: string) {
  for (const status of ACTIVE_JOB_STATUSES) {
    const rows = await tx.query({
      collection: jobsCollection(),
      filters: [
        { field, op: '==', value },
        { field: 'status', op: '==', value: status },
      ],
      limit: 1,
    });
    if (rows.length > 0) return (rows[0]?.data as unknown as Job).jobId;
  }
  return null;
}

export const deleteAccountHandler: ActionHandler<DeleteAccountPayload, DeleteAccountResult> = {
  type: 'deleteAccount',
  idempotent: true,
  parse: zodParse(deleteAccountSchema),
  async execute(tx, ctx) {
    const actorId = ctx.actorId;
    const profile = (await tx.get(userProfileDoc(actorId))) as unknown as UserProfile | null;
    if (profile?.deletionRequestedAt !== undefined) {
      throw new AppError('conflict', 'Your account is already being deleted.', { recoverable: false });
    }

    if ((await hasActiveJob(tx, 'driverActorId', actorId)) !== null) {
      throw new AppError('conflict', 'You have a load on the go. Deliver it first, then delete your account.', {
        recoverable: false,
      });
    }

    const memberships = await membershipsOf(tx, actorId);
    const closing: Tenant[] = [];
    for (const { tenant, member } of memberships) {
      if (member.status !== 'active' || member.role !== 'owner' || tenant.status === 'closed') continue;
      const active = (
        await tx.query({ collection: membersCollection(tenant.tenantId), filters: [{ field: 'status', op: '==', value: 'active' }] })
      )
        .map((r) => r.data as unknown as Member)
        .filter((m) => m.actorId !== actorId);
      if (active.length === 0) {
        closing.push(tenant);
      } else if (!active.some((m) => m.role === 'owner')) {
        throw new AppError(
          'conflict',
          `You are the only owner of ${tenant.name}. Ask MyBackHaul to make someone else its owner, then delete your account.`,
          { recoverable: false }
        );
      }
    }
    for (const tenant of closing) {
      const busy =
        (await hasActiveJob(tx, 'carrierTenantId', tenant.tenantId)) ?? (await hasActiveJob(tx, 'shipperTenantId', tenant.tenantId));
      if (busy !== null) {
        throw new AppError(
          'conflict',
          `${tenant.name} has a load on the go, and it closes when you delete your account. Wait until it is delivered.`,
          { recoverable: false }
        );
      }
    }

    // Access ends now: every membership disabled, so every action is refused.
    for (const { tenant, member } of memberships) {
      if (member.status === 'active') {
        tx.write({ kind: 'update', path: memberDoc(tenant.tenantId, actorId), data: { status: 'disabled' } });
      }
    }
    if (profile !== null) {
      tx.write({ kind: 'update', path: userProfileDoc(actorId), data: { deletionRequestedAt: ctx.now } });
    }
    const taskId = ctx.newId('task');
    const task: OutboxTask = {
      taskId,
      type: 'deleteAccount',
      status: 'pending',
      tenantId: memberships[0]?.tenant.tenantId ?? '',
      actorId,
      tenantIds: memberships.map((m) => m.tenant.tenantId),
      closeTenantIds: closing.map((t) => t.tenantId),
      step: 'subscriptions',
      attempts: 0,
      createdAt: ctx.now,
    };
    tx.write({ kind: 'create', path: outboxTaskDoc(taskId), data: { ...task } });

    // No name or email in the audit: it outlives the erasure.
    return {
      result: { closing: closing.map((t) => t.name) },
      auditDetail: { closeTenantIds: closing.map((t) => t.tenantId), tenantIds: memberships.map((m) => m.tenant.tenantId) },
    };
  },
};
