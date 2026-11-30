import type { DvlaVehicle } from '@mbh/domain';

// Look a vehicle up on the national register by its plate. Called only by the
// drain. Returns null when the register has no such plate (a well-formed "not
// found"); throws VehicleRegistryError on anything else.
export interface VehicleRegistry {
  lookup(registration: string): Promise<DvlaVehicle | null>;
}

export class VehicleRegistryError extends Error {
  readonly recoverable: boolean;
  constructor(message: string, recoverable = true) {
    super(message);
    this.name = 'VehicleRegistryError';
    this.recoverable = recoverable;
  }
}
