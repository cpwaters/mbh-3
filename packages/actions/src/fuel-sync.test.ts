import { describe, expect, it } from 'vitest';
import type { FuelForecourt, FuelForecourtPrice, FuelIndex } from '@mbh/domain';
import { InMemoryDataStore, InMemoryFuelPriceSource } from '@mbh/provider-mocks';
import { runFuelSync, type FuelSyncDeps } from './fuel-sync.js';

// The diesel index kept from Fuel Finder inside the drain: a full refresh a
// few batches per run, then only the changes every 15 minutes.

const id = (n: number) => `${String(n).padStart(16, '0')}${'f'.repeat(48)}`;

function station(n: number, postcode: string | null, over: Partial<FuelForecourt> = {}): FuelForecourt {
  return { nodeId: id(n), postcode, open: true, motorway: false, ...over };
}

// Six Manchester forecourts (one a motorway services), one in Leith, one shut.
const FORECOURTS: FuelForecourt[] = [
  station(1, 'M1 1AA'),
  station(2, 'M2 2BB'),
  station(3, 'M3 3CC'),
  station(4, 'M4 4DD'),
  station(5, 'M5 5EE'),
  station(6, 'M60 1MM', { motorway: true }),
  station(7, 'EH6 6JJ'),
  station(8, 'M8 8HH', { open: false }),
];
const PRICES: FuelForecourtPrice[] = [
  { nodeId: id(1), dieselPence: 140.9 },
  { nodeId: id(2), dieselPence: 141.9 },
  { nodeId: id(3), dieselPence: 142.9 },
  { nodeId: id(4), dieselPence: 143.9 },
  { nodeId: id(5), dieselPence: 144.9 },
  { nodeId: id(6), dieselPence: 204.9 },
  { nodeId: id(7), dieselPence: 150.9 },
  { nodeId: id(8), dieselPence: 99.9 }, // shut: never counted
];

function deps(store: InMemoryDataStore, source: InMemoryFuelPriceSource | null, clock: { now: string }): FuelSyncDeps {
  let n = 0;
  return { store, fuelPrices: source, now: () => clock.now, newId: (p) => `${p}-${++n}` };
}

const minutesLater = (iso: string, minutes: number) => new Date(Date.parse(iso) + minutes * 60_000).toISOString();

async function runUntilIdle(d: FuelSyncDeps, clock: { now: string }, limit = 20): Promise<string[]> {
  const outcomes: string[] = [];
  for (let i = 0; i < limit; i++) {
    const out = await runFuelSync(d);
    outcomes.push(out);
    if (out === 'idle' || out === 'failed') break;
    clock.now = minutesLater(clock.now, 1);
  }
  return outcomes;
}

describe('runFuelSync', () => {
  it('does nothing without Fuel Finder credentials', async () => {
    const clock = { now: '2026-11-30T12:00:00.000Z' };
    expect(await runFuelSync(deps(new InMemoryDataStore(), null, clock))).toBe('off');
  });

  it('builds the index over several runs, motorway services included and shut forecourts left out', async () => {
    const store = new InMemoryDataStore();
    const source = new InMemoryFuelPriceSource(FORECOURTS, PRICES, 1); // one forecourt a batch: many runs
    const clock = { now: '2026-11-30T12:00:00.000Z' };
    const outcomes = await runUntilIdle(deps(store, source, clock), clock);

    expect(outcomes.filter((o) => o === 'areas').length).toBeGreaterThan(1);
    expect(outcomes.at(-1)).toBe('idle');
    const index = (await store.getDoc('platformConfig/fuelIndex')) as unknown as FuelIndex;
    expect(index).toMatchObject({
      ukMedianPence: 143.9,
      forecourts: 7,
      areas: { M: { medianPence: 143.4, count: 6 }, EH: { medianPence: 150.9, count: 1 } },
    });
    // The raw prices stay server-side, in the working copy.
    expect(JSON.stringify(index)).not.toContain('204.9');
    const audit = await store.query({ collection: 'audit', filters: [{ field: 'action', op: '==', value: 'syncFuelIndex' }] });
    expect(audit.map((a) => a.data)).toEqual([expect.objectContaining({ source: 'system', forecourts: 7 })]);
  });

  it('picks up price changes every 15 minutes without a full refresh', async () => {
    const store = new InMemoryDataStore();
    const source = new InMemoryFuelPriceSource(FORECOURTS, PRICES);
    const clock = { now: '2026-11-30T12:00:00.000Z' };
    const d = deps(store, source, clock);
    await runUntilIdle(d, clock);

    clock.now = minutesLater(clock.now, 10);
    expect(await runFuelSync(d)).toBe('idle'); // not yet 15 minutes

    source.changePrice(id(7), 160.9, minutesLater(clock.now, 1));
    clock.now = minutesLater(clock.now, 10);
    source.calls.length = 0;
    expect(await runFuelSync(d)).toBe('incremental');
    expect(source.calls.every((c) => c.endsWith(':since'))).toBe(true);
    expect(((await store.getDoc('platformConfig/fuelIndex')) as unknown as FuelIndex).areas.EH).toEqual({ medianPence: 160.9, count: 1 });
  });

  it('starts a full refresh again after a day', async () => {
    const store = new InMemoryDataStore();
    const source = new InMemoryFuelPriceSource(FORECOURTS, PRICES);
    const clock = { now: '2026-11-30T12:00:00.000Z' };
    const d = deps(store, source, clock);
    await runUntilIdle(d, clock);
    clock.now = minutesLater(clock.now, 24 * 60 + 1);
    expect(await runFuelSync(d)).toBe('areas');
  });

  it('backs off after a failure and carries on from the same batch', async () => {
    const store = new InMemoryDataStore();
    const source = new InMemoryFuelPriceSource(FORECOURTS, PRICES, 1);
    const clock = { now: '2026-11-30T12:00:00.000Z' };
    const d = deps(store, source, clock);
    expect(await runFuelSync(d)).toBe('areas'); // batches 1–3
    source.failOnce('Fuel Finder returned HTTP 503');
    clock.now = minutesLater(clock.now, 1);
    expect(await runFuelSync(d)).toBe('failed');
    expect(await store.getDoc('fuelSync/state')).toMatchObject({ phase: 'areas', batch: 4, lastError: 'Fuel Finder returned HTTP 503' });

    clock.now = minutesLater(clock.now, 1);
    expect(await runFuelSync(d)).toBe('busy'); // backing off for 5 minutes
    clock.now = minutesLater(clock.now, 5);
    source.calls.length = 0;
    expect(await runFuelSync(d)).toBe('areas');
    expect(source.calls[0]).toBe('forecourts:4');
  });

  it('does not run twice at once', async () => {
    const store = new InMemoryDataStore();
    const clock = { now: '2026-11-30T12:00:00.000Z' };
    await store.runBatch([
      { kind: 'set', path: 'fuelSync/state', data: { phase: 'idle', batch: 1, leaseUntil: '2026-11-30T12:02:00.000Z' } },
    ]);
    expect(await runFuelSync(deps(store, new InMemoryFuelPriceSource(FORECOURTS, PRICES), clock))).toBe('busy');
  });
});
