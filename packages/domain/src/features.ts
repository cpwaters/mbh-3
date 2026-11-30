// Platform-wide feature switches the founder flips from the back office
// (Admin → Features). Each is off until switched on: a feature that is not
// ready, or not wanted yet, stays out of every screen.

export interface FeatureFlags {
  // Star ratings on driver and shipper profiles.
  ratings: boolean;
  // A Dual Operator, a company signed up as both shipper and carrier, gets
  // its own "Dual Operator" banner and one plan, Dual Operator Unlimited. Off: it is shown as a
  // carrier and offered the shipper and Driver plans, as before.
  dualOperator: boolean;
  // Carriers' vehicles checked against DVLA's register (tax, MOT, SORN,
  // scrapped). Needs the DVLA_VES_API_KEY secret on the server.
  vehicleChecks: boolean;
  // A load cannot be posted for less than the diesel for its loaded leg.
  // Needs the Fuel Finder credentials on the server for the diesel prices.
  fuelMinimum: boolean;
}

export type FeatureKey = keyof FeatureFlags;

export const DEFAULT_FEATURE_FLAGS: FeatureFlags = {
  ratings: false,
  dualOperator: false,
  vehicleChecks: false,
  fuelMinimum: false,
};

export interface FeatureInfo {
  key: FeatureKey;
  label: string;
  description: string;
}

// What the Features page lists, in order. Adding a feature means adding it to
// FeatureFlags, DEFAULT_FEATURE_FLAGS and here.
export const FEATURES: readonly FeatureInfo[] = [
  {
    key: 'ratings',
    label: 'Ratings',
    description: 'Star ratings on driver and shipper profiles. Off: no rating is shown on any profile.',
  },
  {
    key: 'dualOperator',
    label: 'Dual Operator accounts',
    description:
      'A Dual Operator is a company signed up as both shipper and carrier. On: it gets its own Dual Operator banner and one plan only, Dual Operator Unlimited (unlimited posting and pick-ups). Off: it is shown as a carrier and offered the shipper and Driver plans.',
  },
  {
    key: 'vehicleChecks',
    label: 'DVLA vehicle checks',
    description:
      'Every vehicle added is checked with DVLA: taxed, MOT, SORN, scrapped or exported. Problems show as warnings; nobody is blocked. Needs the DVLA key on the server (docs/runbooks/integrations.md). After switching on, use Tools → Check all vehicles for the fleets already added.',
  },
  {
    key: 'fuelMinimum',
    label: 'Minimum load price (fuel cost)',
    description:
      'A load cannot be posted for less than the diesel for its loaded leg, in the vehicle size the shipper chose, at the median diesel price in the collection area (motorway services included). Shippers see the minimum as they fill in the form. Needs the Fuel Finder credentials on the server.',
  },
];

export const FEATURE_KEYS: readonly FeatureKey[] = FEATURES.map((f) => f.key);

// The stored switches over the defaults: a missing document, or a feature
// added since it was last saved, reads as off. Anything that isn't a feature
// or isn't true/false is ignored.
export function resolveFeatureFlags(stored: Record<string, unknown> | null | undefined): FeatureFlags {
  const flags: FeatureFlags = { ...DEFAULT_FEATURE_FLAGS };
  if (stored == null) return flags;
  for (const key of FEATURE_KEYS) {
    const value = stored[key];
    if (typeof value === 'boolean') flags[key] = value;
  }
  return flags;
}
