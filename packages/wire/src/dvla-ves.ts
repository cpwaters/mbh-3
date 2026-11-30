import { z } from 'zod';
import type { DvlaVehicle } from '@mbh/domain';

// The wire shape of DVLA's Vehicle Enquiry Service
// (POST https://driver-vehicle-licensing.api.gov.uk/vehicle-enquiry/v1/vehicles).
// We validate only the fields we keep. DVLA's own spec and its published test
// responses disagree on some names (motExpiry vs motExpiryDate, wheelPlan vs
// wheelplan), so both are accepted; labs/dvla-ves.ts shows which one the live
// service sends. Every field is optional in DVLA's spec.
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}/).transform((s) => s.slice(0, 10));

const vehicleSchema = z.object({
  registrationNumber: z.string().optional(),
  make: z.string().optional(),
  colour: z.string().optional(),
  fuelType: z.string().optional(),
  yearOfManufacture: z.number().int().optional(),
  revenueWeight: z.number().int().optional(),
  wheelPlan: z.string().optional(),
  wheelplan: z.string().optional(),
  euroStatus: z.string().optional(),
  taxStatus: z.string().optional(),
  taxDueDate: date.optional(),
  motStatus: z.string().optional(),
  motExpiry: date.optional(),
  motExpiryDate: date.optional(),
  markedForExport: z.boolean().optional(),
  markedAsScrapped: z.boolean().optional(),
});

export type VesLookupOutcome =
  | { ok: true; vehicle: DvlaVehicle | null } // null: DVLA has no such plate
  | { ok: false; message: string };

// The ONE mapper from DVLA's response to a DvlaVehicle. 404 is a well-formed
// "not found". Anything else not 200 is the adapter's to classify.
export function parseVesLookup(status: number, json: unknown): VesLookupOutcome {
  if (status === 404) return { ok: true, vehicle: null };
  const parsed = vehicleSchema.safeParse(json);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    return {
      ok: false,
      message: `Unexpected DVLA vehicle response shape: ${first?.path.join('.') ?? ''} ${first?.message ?? 'invalid'}`.trim(),
    };
  }
  const v = parsed.data;
  const out: DvlaVehicle = {};
  const set = <K extends keyof DvlaVehicle>(key: K, value: DvlaVehicle[K] | undefined): void => {
    if (value !== undefined) out[key] = value;
  };
  set('make', v.make);
  set('colour', v.colour);
  set('fuelType', v.fuelType);
  set('yearOfManufacture', v.yearOfManufacture);
  set('revenueWeight', v.revenueWeight);
  set('wheelPlan', v.wheelPlan ?? v.wheelplan);
  set('euroStatus', v.euroStatus);
  set('taxStatus', v.taxStatus);
  set('taxDueDate', v.taxDueDate);
  set('motStatus', v.motStatus);
  set('motExpiry', v.motExpiry ?? v.motExpiryDate);
  set('markedForExport', v.markedForExport);
  set('markedAsScrapped', v.markedAsScrapped);
  return { ok: true, vehicle: out };
}
