import { z } from 'zod';
import {
  AppError,
  RECHECK_COOLDOWN_MS,
  resolveFeatureFlags,
  vehicleNeedsDvlaCheck,
  type OutboxTask,
  type Role,
  type Tenant,
  type Vehicle,
} from '@mbh/domain';
import { featureFlagsDoc, outboxTaskDoc, tenantsCollection, vehicleDoc, vehiclesCollection } from '@mbh/paths';
import type { DocData, TransactionContext, WriteOp } from '@mbh/provider-interfaces';
import type { ActionContext, ActionHandler } from '../context.js';
import { requireFounder } from '../require-founder.js';
import { requireMember } from '../require-member.js';
import { zodParse } from '../parse.js';

// DVLA vehicle checks. Nothing here calls DVLA (non-negotiable 6): each
// action queues a checkVehicle task, and the drain asks DVLA and records the
// answer on the vehicle (drain.ts, processCheckVehicle).

const FLEET_ROLES: readonly Role[] = ['owner', 'dispatcher', 'driver'];

export async function vehicleChecksOn(tx: TransactionContext): Promise<boolean> {
  return resolveFeatureFlags(await tx.get(featureFlagsDoc())).vehicleChecks;
}

// The writes that queue one check: the task, and the vehicle marked as
// queued so the same vehicle is not sent to DVLA twice in an hour. A vehicle
// created in the same transaction carries dvlaQueuedAt itself instead
// (markVehicle false), so the one document is written once.
export function queueVehicleCheckWrites(
  ctx: Pick<ActionContext, 'newId' | 'now'>,
  vehicle: Vehicle,
  markVehicle = true
): WriteOp[] {
  const taskId = ctx.newId('task');
  const task: OutboxTask = {
    taskId,
    type: 'checkVehicle',
    status: 'pending',
    tenantId: vehicle.tenantId,
    vehicleId: vehicle.vehicleId,
    attempts: 0,
    createdAt: ctx.now,
  };
  const ops: WriteOp[] = [{ kind: 'create', path: outboxTaskDoc(taskId), data: { ...task } }];
  if (markVehicle) {
    ops.push({ kind: 'update', path: vehicleDoc(vehicle.tenantId, vehicle.vehicleId), data: { dvlaQueuedAt: ctx.now } });
  }
  return ops;
}

function recentlyQueued(vehicle: Vehicle, now: string): boolean {
  return vehicle.dvlaQueuedAt !== undefined && Date.parse(now) - Date.parse(vehicle.dvlaQueuedAt) < RECHECK_COOLDOWN_MS;
}

const recheckVehicleSchema = z.object({
  carrierTenantId: z.string().min(1),
  vehicleId: z.string().min(1),
});

export type RecheckVehiclePayload = z.infer<typeof recheckVehicleSchema>;

export interface RecheckVehicleResult extends DocData {
  vehicleId: string;
}

// The Re-check button on a vehicle: for after the tax or MOT has been sorted.
export const recheckVehicleHandler: ActionHandler<RecheckVehiclePayload, RecheckVehicleResult> = {
  type: 'recheckVehicle',
  idempotent: true,
  parse: zodParse(recheckVehicleSchema),
  async execute(tx, ctx, payload) {
    await requireMember(tx, payload.carrierTenantId, ctx.actorId, FLEET_ROLES);
    if (!(await vehicleChecksOn(tx))) {
      throw new AppError('conflict', 'Vehicle checks with DVLA are not switched on yet.', { recoverable: false });
    }
    const vehicle = (await tx.get(vehicleDoc(payload.carrierTenantId, payload.vehicleId))) as Vehicle | null;
    if (vehicle === null) throw new AppError('not-found', 'That vehicle is no longer in your fleet.');
    if (!vehicleNeedsDvlaCheck(vehicle)) {
      throw new AppError('conflict', 'DVLA only holds vehicles with their own registration, so trailers are not checked.', {
        recoverable: false,
      });
    }
    if (recentlyQueued(vehicle, ctx.now)) {
      throw new AppError('conflict', 'This vehicle was checked within the last hour. Try again later.', { recoverable: true });
    }
    for (const op of queueVehicleCheckWrites(ctx, vehicle)) tx.write(op);
    return {
      result: { vehicleId: vehicle.vehicleId },
      auditDetail: { tenantId: payload.carrierTenantId, vehicleId: vehicle.vehicleId },
    };
  },
};

// Bounds one press of the founder's button, keeping the transaction small
// and DVLA well inside its 2-a-second limit as the drain works through them.
export const CHECK_ALL_BATCH = 100;

export interface CheckAllVehiclesResult extends DocData {
  queued: number;
  remaining: number; // still to queue: press again
}

// Founder tool: queue a check for every vehicle that has never been checked
// (or not in the last day): what switching checks on needs for the fleets
// added before. Safe to press again: vehicles just queued are skipped.
export const checkAllVehiclesHandler: ActionHandler<Record<string, never>, CheckAllVehiclesResult> = {
  type: 'checkAllVehicles',
  idempotent: true,
  parse: zodParse(z.object({}).strict()),
  async execute(tx, ctx) {
    requireFounder(ctx);
    if (!(await vehicleChecksOn(tx))) {
      throw new AppError('conflict', 'Switch on DVLA vehicle checks under Features first.', { recoverable: false });
    }
    const dayAgo = Date.parse(ctx.now) - 24 * 60 * 60 * 1000;
    const tenants = await tx.query({ collection: tenantsCollection() });
    const due: Vehicle[] = [];
    for (const row of tenants) {
      const tenantId = (row.data as unknown as Tenant).tenantId;
      const vehicles = await tx.query({
        collection: vehiclesCollection(tenantId),
        filters: [{ field: 'status', op: '==', value: 'active' }],
      });
      for (const v of vehicles) {
        const vehicle = v.data as unknown as Vehicle;
        if (!vehicleNeedsDvlaCheck(vehicle) || recentlyQueued(vehicle, ctx.now)) continue;
        if (vehicle.dvla !== undefined && Date.parse(vehicle.dvla.checkedAt) > dayAgo) continue;
        due.push(vehicle);
      }
    }
    const batch = due.slice(0, CHECK_ALL_BATCH);
    for (const vehicle of batch) for (const op of queueVehicleCheckWrites(ctx, vehicle)) tx.write(op);
    return {
      result: { queued: batch.length, remaining: due.length - batch.length },
      auditDetail: { queued: batch.length, remaining: due.length - batch.length },
    };
  },
};
