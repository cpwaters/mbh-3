import { describe, expect, it } from 'vitest';
import { buildFuelIndex, dieselPriceFor, describePriceFloor, loadPriceFloor, median, postcodeArea, type FuelIndex } from './fuel.js';

const NOW = '2026-11-30T12:00:00.000Z';

describe('postcodeArea', () => {
  it('takes the letters before the first digit', () => {
    expect(postcodeArea('M17 1WS')).toBe('M');
    expect(postcodeArea('eh6 6jj')).toBe('EH');
    expect(postcodeArea(' NP4 6JU ')).toBe('NP');
    expect(postcodeArea('not a postcode')).toBeNull();
  });
});

describe('median', () => {
  it('is the middle value, or the mean of the middle two, to one decimal place', () => {
    expect(median([150.9, 140.9, 204.9])).toBe(150.9);
    expect(median([140, 141, 142, 150])).toBe(141.5);
    expect(median([])).toBeNull();
  });
});

describe('buildFuelIndex', () => {
  it('takes the median per area and across the UK, ignoring nonsense prices', () => {
    const index = buildFuelIndex(
      [
        { area: 'M', dieselPence: 140.9 },
        { area: 'M', dieselPence: 142.9 },
        { area: 'M', dieselPence: 204.9 }, // motorway services: included, but the median shrugs it off
        { area: 'EH', dieselPence: 145.9 },
        { area: null, dieselPence: 150.9 },
        { area: 'M', dieselPence: 1.459 }, // pounds, not pence: a data error
      ],
      NOW
    );
    expect(index).toEqual({
      updatedAt: NOW,
      ukMedianPence: 145.9,
      forecourts: 5,
      areas: { EH: { medianPence: 145.9, count: 1 }, M: { medianPence: 142.9, count: 3 } },
    });
  });

  it('has nothing to say with no prices', () => {
    expect(buildFuelIndex([], NOW)).toBeNull();
  });
});

const index: FuelIndex = {
  updatedAt: NOW,
  ukMedianPence: 145,
  forecourts: 100,
  areas: { M: { medianPence: 150, count: 12 }, ZE: { medianPence: 190, count: 2 } },
};

describe('dieselPriceFor', () => {
  it('uses the collection area’s median when it has enough forecourts, the UK median otherwise', () => {
    expect(dieselPriceFor(index, 'M17 1WS')).toEqual({ pencePerLitre: 150, area: 'M' });
    expect(dieselPriceFor(index, 'ZE1 0AA')).toEqual({ pencePerLitre: 145, area: null });
    expect(dieselPriceFor(index, 'XX1 1XX')).toEqual({ pencePerLitre: 145, area: null });
  });
});

describe('loadPriceFloor', () => {
  it('is the diesel for the loaded leg, rounded up to the pound', () => {
    // 208 miles = 334.7 km; an artic at 35 L/100 km uses 117.2 L; at 150p = £175.74 → £176.
    const floor = loadPriceFloor(index, { distanceMiles: 208, vehicleSize: 'artic', collectionPostcode: 'M17 1WS' });
    expect(floor).toMatchObject({ minimumPence: 17_600, litres: 117.2, diesel: { pencePerLitre: 150, area: 'M' } });
    expect(describePriceFloor(floor)).toBe('diesel for 208 miles in an artic at 150.0p a litre (the median in M postcodes)');
  });

  it('is lower for smaller vehicles, and never below £1', () => {
    expect(loadPriceFloor(index, { distanceMiles: 208, vehicleSize: 'van', collectionPostcode: 'M1 1AA' }).minimumPence).toBe(4_600);
    expect(loadPriceFloor(index, { distanceMiles: 208, vehicleSize: 'rigid', collectionPostcode: 'M1 1AA' }).minimumPence).toBe(12_600);
    expect(loadPriceFloor(index, { distanceMiles: 0.2, vehicleSize: 'van', collectionPostcode: 'M1 1AA' }).minimumPence).toBe(100);
  });
});
