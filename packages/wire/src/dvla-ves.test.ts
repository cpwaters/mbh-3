import { describe, expect, it } from 'vitest';
import { parseVesLookup } from './dvla-ves.js';

// Bodies modelled on DVLA's published examples: the spec's (WN67DSO) and the
// test-environment HGV (AA19PPP), which use different names for some fields.
describe('parseVesLookup', () => {
  it('maps the spec’s field names', () => {
    const out = parseVesLookup(200, {
      registrationNumber: 'WN67DSO',
      taxStatus: 'Untaxed',
      taxDueDate: '2017-12-25',
      motStatus: 'No details held by DVLA',
      motExpiry: '2008-12-25',
      make: 'ROVER',
      wheelPlan: '2 AXLE RIGID BODY',
      yearOfManufacture: 2004,
      engineCapacity: 1796,
      co2Emissions: 0,
      markedForExport: false,
      monthOfFirstRegistrationWithDVLA: 12,
      realDrivingEmissions: '1',
    });
    expect(out).toEqual({
      ok: true,
      vehicle: {
        make: 'ROVER',
        wheelPlan: '2 AXLE RIGID BODY',
        yearOfManufacture: 2004,
        taxStatus: 'Untaxed',
        taxDueDate: '2017-12-25',
        motStatus: 'No details held by DVLA',
        motExpiry: '2008-12-25',
        markedForExport: false,
      },
    });
  });

  it('maps the test environment’s names for the same fields', () => {
    const out = parseVesLookup(200, {
      registrationNumber: 'AA19PPP',
      co2Emissions: 0,
      engineCapacity: 2000,
      euroStatus: 'EURO6',
      markedForExport: false,
      fuelType: 'PETROL',
      revenueWeight: 44000,
      colour: 'RED',
      make: 'FORD',
      yearOfManufacture: 2016,
      taxDueDate: '2027-11-30',
      taxStatus: 'Taxed',
      dateOfLastV5CIssued: '2019-05-20',
      wheelplan: '3 AXLE + 3 AXLE ARTIC',
      monthOfFirstDvlaRegistration: '2016-09',
      monthOfFirstRegistration: '2016-09',
      motStatus: 'Valid',
      motExpiryDate: '2027-11-30',
    });
    expect(out).toMatchObject({
      ok: true,
      vehicle: { wheelPlan: '3 AXLE + 3 AXLE ARTIC', motExpiry: '2027-11-30', revenueWeight: 44000, euroStatus: 'EURO6' },
    });
  });

  it('reads 404 as no such vehicle', () => {
    expect(
      parseVesLookup(404, { errors: [{ status: '404', code: '404', title: 'Vehicle Not Found', detail: 'Record for vehicle not found' }] })
    ).toEqual({ ok: true, vehicle: null });
  });

  it('refuses a body that is not a vehicle', () => {
    expect(parseVesLookup(200, { make: 42 })).toMatchObject({ ok: false });
    expect(parseVesLookup(200, 'nope')).toMatchObject({ ok: false });
  });
});
