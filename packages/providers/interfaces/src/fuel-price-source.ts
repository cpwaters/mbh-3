import type { FuelForecourt, FuelForecourtPrice } from '@mbh/domain';

// Where forecourt details and pump prices come from. Called only by the
// drain. Both are fetched a batch at a time (batches start at 1); null means
// there is no such batch: the previous one was the last.
export interface FuelPriceSource {
  forecourts(batch: number): Promise<FuelForecourt[] | null>;
  // `since` (ISO-8601 UTC): only forecourts whose prices changed since then.
  prices(batch: number, since?: string): Promise<FuelForecourtPrice[] | null>;
}

export class FuelPriceSourceError extends Error {
  readonly recoverable: boolean;
  constructor(message: string, recoverable = true) {
    super(message);
    this.name = 'FuelPriceSourceError';
    this.recoverable = recoverable;
  }
}
