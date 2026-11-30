import { describe, expect, it } from 'vitest';
import { makesMatch, vehicleCheckIssues, vehicleNeedsDvlaCheck, vehiclePassesDvlaCheck, type DvlaVehicleCheck } from './vehicle-check.js';

const NOW = '2026-11-30T12:00:00.000Z';
const declared = { make: 'DAF', registration: 'AB12 CDE' };
const check = (vehicle: DvlaVehicleCheck['vehicle'], found = true): DvlaVehicleCheck => ({
  checkedAt: NOW,
  registration: 'AB12CDE',
  found,
  ...(vehicle !== undefined ? { vehicle } : {}),
});

describe('vehicleCheckIssues', () => {
  it('finds nothing wrong with a taxed vehicle with a valid MOT', () => {
    const c = check({ make: 'DAF', taxStatus: 'Taxed', taxDueDate: '2027-06-01', motStatus: 'Valid', motExpiry: '2027-03-12' });
    expect(vehicleCheckIssues(c, declared, NOW)).toEqual([]);
    expect(vehiclePassesDvlaCheck(c, declared, NOW)).toBe(true);
  });

  it('flags what would keep a vehicle off the road', () => {
    expect(vehicleCheckIssues(check({ taxStatus: 'SORN' }), declared, NOW)).toEqual(['sorn']);
    expect(vehicleCheckIssues(check({ taxStatus: 'Untaxed' }), declared, NOW)).toEqual(['untaxed']);
    expect(vehicleCheckIssues(check({ taxStatus: 'Taxed', taxDueDate: '2026-11-01' }), declared, NOW)).toEqual(['untaxed']);
    expect(vehicleCheckIssues(check({ motStatus: 'Not valid' }), declared, NOW)).toEqual(['mot_expired']);
    expect(vehicleCheckIssues(check({ motStatus: 'Valid', motExpiry: '2026-11-29' }), declared, NOW)).toEqual(['mot_expired']);
    expect(vehicleCheckIssues(check({ markedAsScrapped: true, markedForExport: true }), declared, NOW)).toEqual(['scrapped', 'exported']);
    expect(vehicleCheckIssues(check(undefined, false), declared, NOW)).toEqual(['not_found']);
    expect(vehiclePassesDvlaCheck(check({ taxStatus: 'SORN' }), declared, NOW)).toBe(false);
  });

  it('works out an expiry as of now, so an MOT that has since run out shows as expired', () => {
    const c = check({ motStatus: 'Valid', motExpiry: '2026-12-15' });
    expect(vehicleCheckIssues(c, declared, NOW)).toEqual(['mot_due_soon']);
    expect(vehicleCheckIssues(c, declared, '2026-12-16T09:00:00.000Z')).toEqual(['mot_expired']);
  });

  it('keeps the tick for reminders and a make typo, but not for anything serious', () => {
    const c = check({ make: 'SCANIA', taxStatus: 'Taxed', taxDueDate: '2026-12-10', motStatus: 'Valid', motExpiry: '2026-12-20' });
    expect(vehicleCheckIssues(c, declared, NOW)).toEqual(['tax_due_soon', 'mot_due_soon', 'make_mismatch']);
    expect(vehiclePassesDvlaCheck(c, declared, NOW)).toBe(true);
  });

  it('does not count a brand-new vehicle with no MOT yet as a problem', () => {
    expect(vehicleCheckIssues(check({ taxStatus: 'Taxed', motStatus: 'No details held by DVLA' }), declared, NOW)).toEqual([]);
  });

  it('notices when the check was for a different plate', () => {
    expect(vehicleCheckIssues({ ...check({}), registration: 'ZZ99ZZZ' }, declared, NOW)).toContain('plate_changed');
  });
});

describe('makesMatch', () => {
  it('allows the trade name for DVLA’s full one, either way round', () => {
    expect(makesMatch('Mercedes', 'MERCEDES-BENZ')).toBe(true);
    expect(makesMatch('Mercedes-Benz', 'MERCEDES')).toBe(true);
    expect(makesMatch('Volvo', 'SCANIA')).toBe(false);
    expect(makesMatch('', 'SCANIA')).toBe(true);
  });
});

describe('vehicleNeedsDvlaCheck', () => {
  it('skips trailers, vehicles with no plate and retired ones', () => {
    expect(vehicleNeedsDvlaCheck({ vehicleType: 'unit', registration: 'AB12 CDE', status: 'active' })).toBe(true);
    expect(vehicleNeedsDvlaCheck({ vehicleType: 'trailer', registration: '', status: 'active' })).toBe(false);
    expect(vehicleNeedsDvlaCheck({ vehicleType: 'van', registration: '', status: 'active' })).toBe(false);
    expect(vehicleNeedsDvlaCheck({ vehicleType: 'rigid', registration: 'AB12 CDE', status: 'retired' })).toBe(false);
  });
});
