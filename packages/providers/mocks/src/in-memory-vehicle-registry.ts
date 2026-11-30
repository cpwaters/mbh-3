import { compactRegistration, type DvlaVehicle } from '@mbh/domain';
import { type VehicleRegistry, VehicleRegistryError } from '@mbh/provider-interfaces';

// Scriptable in-memory VehicleRegistry — the CI default. Plates it does not
// know come back as not found. `failOnce` forces one error.
export class InMemoryVehicleRegistry implements VehicleRegistry {
  readonly lookups: string[] = [];
  private readonly vehicles = new Map<string, DvlaVehicle>();
  private fail: { message: string; recoverable: boolean } | null = null;

  constructor(vehicles: Record<string, DvlaVehicle> = {}) {
    for (const [plate, v] of Object.entries(vehicles)) this.vehicles.set(compactRegistration(plate), v);
  }

  failOnce(message = 'scripted registry failure', recoverable = true): this {
    this.fail = { message, recoverable };
    return this;
  }

  async lookup(registration: string): Promise<DvlaVehicle | null> {
    if (this.fail !== null) {
      const { message, recoverable } = this.fail;
      this.fail = null;
      throw new VehicleRegistryError(message, recoverable);
    }
    const plate = compactRegistration(registration);
    this.lookups.push(plate);
    return this.vehicles.get(plate) ?? null;
  }
}
