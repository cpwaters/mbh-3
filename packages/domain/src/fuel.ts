// Diesel prices and the minimum price for a load.
//
// The UK Government's Fuel Finder publishes every forecourt's pump prices.
// The drain boils them down to one public document: the median diesel price
// in each postcode area, motorway services included, and across the UK
// (FuelIndex). A load's minimum price is what the diesel for its loaded leg
// costs in the vehicle size the shipper chose, at the median price where the
// load is collected. A shipper cannot post a load for less (docs/adr/0005).
// Raw forecourt prices are never published: Fuel Finder's terms forbid
// redistributing them.

// One forecourt, and its standard diesel (B7) price, as the drain reads them.
export interface FuelForecourt {
  nodeId: string;
  postcode: string | null;
  open: boolean;
  motorway: boolean;
}

export interface FuelForecourtPrice {
  nodeId: string;
  dieselPence: number | null; // pence per litre
}

export const FUEL_FINDER_CREDIT = 'Fuel prices: UK Government Fuel Finder';

// The vehicle a load needs. Exactly one, chosen by the shipper.
// The same values as the carrier filter's sizes (LOAD_VEHICLE_SIZES in
// listing.ts).
export type LoadVehicleSize = 'van' | 'rigid' | 'artic';

export function isLoadVehicleSize(value: string): value is LoadVehicleSize {
  return value === 'van' || value === 'rigid' || value === 'artic';
}

// Diesel used per 100 km, loaded. Deliberately middle-of-the-road figures:
// a 3.5 t van at about 30 mpg, a rigid at about 12 mpg, a 44 t artic at about
// 8 mpg.
export const LITRES_PER_100KM: Readonly<Record<LoadVehicleSize, number>> = {
  van: 9,
  rigid: 25,
  artic: 35,
};

export interface FuelAreaPrice {
  medianPence: number; // pence per litre, to one decimal place
  count: number; // forecourts with a diesel price in the area
}

// platformConfig/fuelIndex: readable by any signed-in user.
export interface FuelIndex {
  updatedAt: string;
  ukMedianPence: number;
  forecourts: number;
  areas: Record<string, FuelAreaPrice>; // keyed by postcode area: "M", "EH", …
}

// An area needs this many forecourts before its own median is used; below
// that the UK median stands in, so one odd forecourt can't set a price.
export const MIN_AREA_FORECOURTS = 5;

// Any diesel price outside this range (pence per litre) is a data error, not a
// price, and is left out.
export const MIN_SANE_DIESEL_PENCE = 80;
export const MAX_SANE_DIESEL_PENCE = 400;

export function isSaneDieselPrice(pence: number): boolean {
  return Number.isFinite(pence) && pence >= MIN_SANE_DIESEL_PENCE && pence <= MAX_SANE_DIESEL_PENCE;
}

// "M17 1WS" → "M", "EH6 6JJ" → "EH". The letters before the first digit.
export function postcodeArea(postcode: string): string | null {
  const match = /^([A-Z]{1,2})\d/.exec(postcode.trim().toUpperCase());
  return match?.[1] ?? null;
}

export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const value = sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  return Math.round(value * 10) / 10;
}

// The index from each forecourt's diesel price and postcode area. Forecourts
// with no known area count towards the UK median only.
export function buildFuelIndex(
  forecourts: readonly { area: string | null; dieselPence: number }[],
  now: string
): FuelIndex | null {
  const sane = forecourts.filter((f) => isSaneDieselPrice(f.dieselPence));
  const uk = median(sane.map((f) => f.dieselPence));
  if (uk === null) return null;
  const byArea = new Map<string, number[]>();
  for (const f of sane) {
    if (f.area === null) continue;
    const list = byArea.get(f.area) ?? [];
    list.push(f.dieselPence);
    byArea.set(f.area, list);
  }
  const areas: Record<string, FuelAreaPrice> = {};
  for (const [area, prices] of [...byArea.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    areas[area] = { medianPence: median(prices) as number, count: prices.length };
  }
  return { updatedAt: now, ukMedianPence: uk, forecourts: sane.length, areas };
}

export interface DieselPrice {
  pencePerLitre: number;
  area: string | null; // the postcode area whose median it is, or null for the UK median
}

export function dieselPriceFor(index: FuelIndex, collectionPostcode: string): DieselPrice {
  const area = postcodeArea(collectionPostcode);
  const local = area !== null ? index.areas[area] : undefined;
  if (local !== undefined && local.count >= MIN_AREA_FORECOURTS) {
    return { pencePerLitre: local.medianPence, area };
  }
  return { pencePerLitre: index.ukMedianPence, area: null };
}

const KM_PER_MILE = 1.609344;

export interface LoadPriceFloor {
  minimumPence: number; // rounded UP to the next whole pound
  distanceMiles: number;
  vehicleSize: LoadVehicleSize;
  litres: number;
  diesel: DieselPrice;
}

// The least a load may be posted for: the diesel for its loaded leg.
export function loadPriceFloor(
  index: FuelIndex,
  input: { distanceMiles: number; vehicleSize: LoadVehicleSize; collectionPostcode: string }
): LoadPriceFloor {
  const diesel = dieselPriceFor(index, input.collectionPostcode);
  const litres = (input.distanceMiles * KM_PER_MILE * LITRES_PER_100KM[input.vehicleSize]) / 100;
  const pence = litres * diesel.pencePerLitre;
  return {
    minimumPence: Math.max(100, Math.ceil(pence / 100) * 100),
    distanceMiles: input.distanceMiles,
    vehicleSize: input.vehicleSize,
    litres: Math.round(litres * 10) / 10,
    diesel,
  };
}

// How the minimum reads to a shipper.
export function describePriceFloor(floor: LoadPriceFloor): string {
  const where = floor.diesel.area !== null ? `the median in ${floor.diesel.area} postcodes` : 'the UK median';
  return `diesel for ${Math.round(floor.distanceMiles)} miles in ${floor.vehicleSize === 'artic' ? 'an' : 'a'} ${
    floor.vehicleSize
  } at ${floor.diesel.pencePerLitre.toFixed(1)}p a litre (${where})`;
}

export const METRES_PER_MILE = 1609.344;

// What a load was checked against when it was posted, kept on the load.
export interface LoadFuelFloor {
  minimumPence: number;
  pencePerLitre: number;
  area: string | null;
  distanceMiles: number;
  vehicleSize: LoadVehicleSize;
}

export function fuelFloorRecord(floor: LoadPriceFloor): LoadFuelFloor {
  return {
    minimumPence: floor.minimumPence,
    pencePerLitre: floor.diesel.pencePerLitre,
    area: floor.diesel.area,
    distanceMiles: Math.round(floor.distanceMiles),
    vehicleSize: floor.vehicleSize,
  };
}

// A load taken off the board because, on the route the server worked out,
// its price is below the diesel it needs (it got past the form's check).
export interface LoadFuelHold {
  minimumPence: number;
  distanceMiles: number;
  heldAt: string;
}

// The server's route may differ a little from the one the form used, so a
// load is only held when it is clearly short: more than 10% under.
export const FUEL_HOLD_TOLERANCE = 0.9;

export function shouldHoldForFuel(pricePence: number, floor: LoadPriceFloor): boolean {
  return pricePence < floor.minimumPence * FUEL_HOLD_TOLERANCE;
}

// The longest loaded leg the form will accept, in miles. Lands End to John
// o' Groats is about 840.
export const MAX_LOAD_DISTANCE_MILES = 1500;
