import { z } from 'zod';
import {
  AppError,
  describePriceFloor,
  formatGbp,
  fuelFloorRecord,
  isLoadVehicleSize,
  listingFromLoad,
  loadPriceFloor,
  MAX_LOAD_DISTANCE_MILES,
  MAX_LOAD_PRICE_GBP_PENCE,
  resolveFeatureFlags,
  type FuelIndex,
  type Load,
  type LoadFuelFloor,
  type OutboxTask,
  type Role,
} from '@mbh/domain';
import { featureFlagsDoc, fuelIndexDoc, listingDoc, loadDoc, outboxTaskDoc } from '@mbh/paths';
import type { TransactionContext } from '@mbh/provider-interfaces';
import type { DocData } from '@mbh/provider-interfaces';
import type { ActionHandler } from '../context.js';
import { requireMember } from '../require-member.js';
import { requireTenantCapability } from '../require-capability.js';
import { requireLoadAllowance } from '../require-plan.js';
import { zodParse } from '../parse.js';

// Shippers post loads. Roles allowed to list.
const LISTING_ROLES: readonly Role[] = ['owner', 'dispatcher'];

const addressSchema = z.object({
  line1: z.string().min(1),
  town: z.string().min(1),
  postcode: z.string().min(1),
});

const contactSchema = z.object({ name: z.string(), email: z.string(), phone: z.string() });

// Optional distributor create-load metadata (see LoadPostingDetails).
const postingDetailsSchema = z.object({
  sourceCompanyName: z.string(),
  destinationCompanyName: z.string(),
  sourceContact: contactSchema,
  destinationContact: contactSchema,
  pickupTime: z.string(),
  deliveryTime: z.string(),
  distanceMiles: z.number(),
  volumeM3: z.number(),
  specialInstructions: z.string(),
  vehicleSizes: z.array(z.string()),
  vehicleTypes: z.array(z.string()),
  paymentType: z.object({ invoiced: z.boolean(), instantPayment: z.boolean() }),
});

const postLoadSchema = z.object({
  shipperTenantId: z.string().min(1),
  origin: addressSchema,
  destination: addressSchema,
  consignment: z.object({
    description: z.string().min(1),
    weightKg: z.number().positive().finite(),
    palletCount: z.number().int().positive(),
    adrRequired: z.boolean().optional(),
  }),
  priceGbpPence: z.number().int().positive().max(MAX_LOAD_PRICE_GBP_PENCE),
  pickupBy: z.string().min(1),
  deliverBy: z.string().min(1),
  postingDetails: postingDetailsSchema.optional(),
});

export type PostLoadPayload = z.infer<typeof postLoadSchema>;

export interface PostLoadResult extends DocData {
  loadId: string;
}

export const postLoadHandler: ActionHandler<PostLoadPayload, PostLoadResult> = {
  type: 'postLoad',
  idempotent: true,
  parse: zodParse(postLoadSchema),
  async execute(tx, ctx, payload) {
    await requireMember(tx, payload.shipperTenantId, ctx.actorId, LISTING_ROLES);
    const tenant = await requireTenantCapability(tx, payload.shipperTenantId, 'shipper');
    await requireLoadAllowance(tx, tenant, ctx.now);
    const fuelFloor = await requireFuelMinimum(tx, payload);

    const loadId = ctx.newId('load');
    const load: Load = {
      loadId,
      tenantId: payload.shipperTenantId,
      status: 'available',
      origin: payload.origin,
      destination: payload.destination,
      consignment: {
        description: payload.consignment.description,
        weightKg: payload.consignment.weightKg,
        palletCount: payload.consignment.palletCount,
        ...(payload.consignment.adrRequired === true ? { adrRequired: true } : {}),
      },
      priceGbpPence: payload.priceGbpPence,
      pickupBy: payload.pickupBy,
      deliverBy: payload.deliverBy,
      createdAt: ctx.now,
      ...(payload.postingDetails !== undefined ? { postingDetails: payload.postingDetails } : {}),
      ...(fuelFloor !== null ? { fuelFloor } : {}),
    };

    tx.write({ kind: 'create', path: loadDoc(loadId), data: { ...load } });

    // The carrier-facing projection (ADR-0002): raw loads stay shipper-private;
    // carriers browse this safe view. Written atomically with the load.
    tx.write({ kind: 'create', path: listingDoc(loadId), data: { ...listingFromLoad(load) } });

    // Enqueue outbound enrichment (geocode + route) for the drain to process,
    // atomically with the load itself — the work can never be lost or run in
    // the request path. Third-party calls happen only in the scheduled drain.
    const taskId = ctx.newId('task');
    const task: OutboxTask = {
      taskId,
      type: 'enrichLoadRoute',
      status: 'pending',
      tenantId: payload.shipperTenantId,
      loadId,
      attempts: 0,
      createdAt: ctx.now,
    };
    tx.write({ kind: 'create', path: outboxTaskDoc(taskId), data: { ...task } });

    return { result: { loadId }, auditDetail: { loadId, tenantId: payload.shipperTenantId } };
  },
};

// The minimum load price (feature fuelMinimum): a load may not be posted for
// less than the diesel for its loaded leg, in the one vehicle size the shipper
// chose, at the median diesel price where it is collected (fuel.ts). The
// distance is the one the form worked out from the postcodes; the drain
// checks again on its own route (drain.ts, recordEnrichment). Reads only.
async function requireFuelMinimum(tx: TransactionContext, payload: PostLoadPayload): Promise<LoadFuelFloor | null> {
  if (!resolveFeatureFlags(await tx.get(featureFlagsDoc())).fuelMinimum) return null;
  const details = payload.postingDetails;
  const size = details?.vehicleSizes.length === 1 ? details.vehicleSizes[0] : undefined;
  if (size === undefined || !isLoadVehicleSize(size)) {
    throw new AppError('invalid-payload', 'Choose the one vehicle size this load needs: van, rigid or artic.', {
      field: 'vehicleSizes',
    });
  }
  const miles = details?.distanceMiles ?? 0;
  if (!(miles > 0 && miles <= MAX_LOAD_DISTANCE_MILES)) {
    throw new AppError(
      'invalid-payload',
      'The driving distance has not been worked out yet. Check both postcodes, then try again.',
      { field: 'distanceMiles' }
    );
  }
  // No diesel prices yet (Fuel Finder not set up, or the first refresh still
  // running): there is nothing to check against, so the load goes through.
  const index = (await tx.get(fuelIndexDoc())) as FuelIndex | null;
  if (index === null) return null;
  const floor = loadPriceFloor(index, { distanceMiles: miles, vehicleSize: size, collectionPostcode: payload.origin.postcode });
  if (payload.priceGbpPence < floor.minimumPence) {
    throw new AppError(
      'invalid-payload',
      `The least this load can be posted for is ${formatGbp(floor.minimumPence)}: the ${describePriceFloor(floor)}.`,
      { field: 'priceGbpPence' }
    );
  }
  return fuelFloorRecord(floor);
}
