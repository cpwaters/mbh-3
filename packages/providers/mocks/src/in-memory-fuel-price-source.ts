import type { FuelForecourt, FuelForecourtPrice } from '@mbh/domain';
import { type FuelPriceSource, FuelPriceSourceError } from '@mbh/provider-interfaces';

// Scriptable in-memory FuelPriceSource — the CI default. Serves the given
// forecourts and prices in batches of `batchSize`. `since` returns only the
// prices set with `changePrice` after that time. `failOnce` forces an error.
export class InMemoryFuelPriceSource implements FuelPriceSource {
  readonly calls: string[] = [];
  private prices_: Map<string, { pence: number | null; changedAt: string }>;
  private fail: { message: string; recoverable: boolean } | null = null;

  constructor(
    private readonly forecourtList: FuelForecourt[],
    prices: FuelForecourtPrice[],
    private readonly batchSize = 500
  ) {
    this.prices_ = new Map(prices.map((p) => [p.nodeId, { pence: p.dieselPence, changedAt: '1970-01-01T00:00:00.000Z' }]));
  }

  changePrice(nodeId: string, pence: number, at: string): this {
    this.prices_.set(nodeId, { pence, changedAt: at });
    return this;
  }

  failOnce(message = 'scripted fuel source failure', recoverable = true): this {
    this.fail = { message, recoverable };
    return this;
  }

  private page<T>(all: T[], batch: number): T[] | null {
    const start = (batch - 1) * this.batchSize;
    if (batch < 1 || (start >= all.length && !(batch === 1 && all.length === 0))) return null;
    return all.slice(start, start + this.batchSize);
  }

  private check(): void {
    if (this.fail !== null) {
      const { message, recoverable } = this.fail;
      this.fail = null;
      throw new FuelPriceSourceError(message, recoverable);
    }
  }

  async forecourts(batch: number): Promise<FuelForecourt[] | null> {
    this.calls.push(`forecourts:${batch}`);
    this.check();
    return this.page(this.forecourtList, batch);
  }

  async prices(batch: number, since?: string): Promise<FuelForecourtPrice[] | null> {
    this.calls.push(`prices:${batch}${since !== undefined ? `:since` : ''}`);
    this.check();
    const rows = [...this.prices_.entries()]
      .filter(([, p]) => since === undefined || p.changedAt >= since)
      .map(([nodeId, p]) => ({ nodeId, dieselPence: p.pence }));
    return this.page(rows, batch);
  }
}
