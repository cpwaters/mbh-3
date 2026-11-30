import type { Vehicle } from './entities.js';

// A vehicle checked against the DVLA's register (Vehicle Enquiry Service).
// The carrier declares a plate; DVLA says whether it is taxed, has a valid MOT
// and is still on the road. Nothing here blocks anyone: problems are shown as
// warnings, and a vehicle with none counts as "checked with DVLA"
// (docs/adr/0005-government-data-checks.md).

// What DVLA told us, kept to the fields a haulage check needs. No personal
// data: the Vehicle Enquiry Service returns none.
export interface DvlaVehicle {
  make?: string;
  colour?: string;
  fuelType?: string;
  yearOfManufacture?: number;
  revenueWeight?: number; // kg
  wheelPlan?: string; // e.g. "3 AXLE + 3 AXLE ARTIC"
  euroStatus?: string;
  taxStatus?: string; // Taxed | Untaxed | SORN | Not Taxed for on Road Use
  taxDueDate?: string; // YYYY-MM-DD
  motStatus?: string; // Valid | Not valid | No details held by DVLA | No results returned
  motExpiry?: string; // YYYY-MM-DD
  markedForExport?: boolean;
  markedAsScrapped?: boolean;
}

export interface DvlaVehicleCheck {
  checkedAt: string; // ISO-8601 UTC
  registration: string; // the plate that was checked
  found: boolean; // false: DVLA has no record of that plate
  vehicle?: DvlaVehicle; // present when found
}

export type VehicleCheckIssue =
  | 'not_found'
  | 'untaxed'
  | 'sorn'
  | 'not_taxed_for_road'
  | 'tax_due_soon'
  | 'mot_expired'
  | 'mot_due_soon'
  | 'scrapped'
  | 'exported'
  | 'make_mismatch'
  | 'plate_changed';

// How a warning reads to the carrier, in the trade's words.
export const VEHICLE_CHECK_ISSUE_LABELS: Readonly<Record<VehicleCheckIssue, string>> = {
  not_found: 'DVLA has no record of this registration',
  untaxed: 'Not taxed',
  sorn: 'Declared off the road (SORN)',
  not_taxed_for_road: 'Not taxed for use on the road',
  tax_due_soon: 'Tax due within 30 days',
  mot_expired: 'MOT expired',
  mot_due_soon: 'MOT due within 30 days',
  scrapped: 'Marked as scrapped',
  exported: 'Marked as exported',
  make_mismatch: 'Make does not match DVLA',
  plate_changed: 'Registration changed since the last check',
};

// Problems that mean the vehicle should not be on the road, as opposed to
// reminders (due soon) or a likely typo (make).
export const SERIOUS_VEHICLE_CHECK_ISSUES: readonly VehicleCheckIssue[] = [
  'not_found',
  'untaxed',
  'sorn',
  'not_taxed_for_road',
  'mot_expired',
  'scrapped',
  'exported',
];

// Whether a vehicle can be checked at all: a trailer carries no DVLA
// registration of its own (see vehicle.ts), and nothing can be checked
// without a plate.
export function vehicleNeedsDvlaCheck(vehicle: Pick<Vehicle, 'vehicleType' | 'registration' | 'status'>): boolean {
  return vehicle.vehicleType !== 'trailer' && vehicle.registration.trim() !== '' && vehicle.status === 'active';
}

const DAY_MS = 24 * 60 * 60 * 1000;
export const DUE_SOON_DAYS = 30;

// DVLA takes and returns plates with no spaces.
export function compactRegistration(registration: string): string {
  return registration.replace(/\s+/g, '').toUpperCase();
}

const comparable = (s: string): string => s.toUpperCase().replace(/[^A-Z0-9]/g, '');

// "Mercedes" matches DVLA's "MERCEDES-BENZ"; "Volvo" does not match "SCANIA".
export function makesMatch(declared: string, dvla: string): boolean {
  const a = comparable(declared);
  const b = comparable(dvla);
  if (a === '' || b === '') return true; // nothing to compare
  return a.includes(b) || b.includes(a);
}

// A DVLA date (YYYY-MM-DD) as the end of that UK day, roughly: anything due
// "on" a date is still fine during it.
function endOfDay(date: string): number {
  return Date.parse(`${date}T23:59:59.999Z`);
}

// The warnings for a vehicle as of `now`. Worked out when shown, not stored,
// so an MOT that runs out tomorrow shows as expired tomorrow without another
// call to DVLA.
export function vehicleCheckIssues(
  check: DvlaVehicleCheck,
  declared: Pick<Vehicle, 'make' | 'registration'>,
  now: string
): VehicleCheckIssue[] {
  const issues: VehicleCheckIssue[] = [];
  if (compactRegistration(check.registration) !== compactRegistration(declared.registration)) {
    issues.push('plate_changed');
  }
  if (!check.found || check.vehicle === undefined) {
    issues.push('not_found');
    return issues;
  }
  const v = check.vehicle;
  const nowMs = Date.parse(now);

  if (v.markedAsScrapped === true) issues.push('scrapped');
  if (v.markedForExport === true) issues.push('exported');

  const tax = (v.taxStatus ?? '').toLowerCase();
  if (tax === 'sorn') issues.push('sorn');
  else if (tax === 'untaxed') issues.push('untaxed');
  else if (tax === 'not taxed for on road use') issues.push('not_taxed_for_road');
  else if (v.taxDueDate !== undefined) {
    const due = endOfDay(v.taxDueDate);
    if (due < nowMs) issues.push('untaxed');
    else if (due - nowMs <= DUE_SOON_DAYS * DAY_MS) issues.push('tax_due_soon');
  }

  // "No details held" / "No results returned" is normal for a vehicle too
  // new for its first test, so it is not a warning on its own.
  const mot = (v.motStatus ?? '').toLowerCase();
  if (v.motExpiry !== undefined) {
    const expires = endOfDay(v.motExpiry);
    if (expires < nowMs || mot === 'not valid') issues.push('mot_expired');
    else if (expires - nowMs <= DUE_SOON_DAYS * DAY_MS) issues.push('mot_due_soon');
  } else if (mot === 'not valid') {
    issues.push('mot_expired');
  }

  if (v.make !== undefined && !makesMatch(declared.make, v.make)) issues.push('make_mismatch');
  return issues;
}

// A vehicle "checked with DVLA": found, and nothing serious against it.
// Reminders (due soon) and a make typo do not take the tick away.
export function vehiclePassesDvlaCheck(
  check: DvlaVehicleCheck | undefined,
  declared: Pick<Vehicle, 'make' | 'registration'>,
  now: string
): boolean {
  if (check === undefined) return false;
  const issues = vehicleCheckIssues(check, declared, now);
  return !issues.some((i) => SERIOUS_VEHICLE_CHECK_ISSUES.includes(i) || i === 'plate_changed');
}

// How soon a carrier may ask DVLA again for the same vehicle.
export const RECHECK_COOLDOWN_MS = 60 * 60 * 1000;
