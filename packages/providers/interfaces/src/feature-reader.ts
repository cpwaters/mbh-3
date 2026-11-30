import type { FeatureFlags, FuelIndex } from '@mbh/domain';

// The platform's feature switches (Admin → Features). Any signed-in user may
// read them; a missing document reads as every feature off.
export interface FeatureReader {
  featureFlags(): Promise<FeatureFlags>;
  // The median diesel prices the minimum load price uses; null until the
  // drain has built them.
  fuelIndex(): Promise<FuelIndex | null>;
}
