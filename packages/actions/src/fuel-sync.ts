import { buildFuelIndex, postcodeArea, type FuelIndex } from '@mbh/domain';
import { auditDoc, fuelIndexDoc, fuelSyncDoc } from '@mbh/paths';
import type { DataStore, DocData, FuelPriceSource } from '@mbh/provider-interfaces';

// Keeps platformConfig/fuelIndex (median diesel per postcode area and across
// the UK) up to date from Fuel Finder. Runs inside the one-minute drain, so
// there is still no third function (non-negotiable 5):
//
// - Once a day, a full refresh: every forecourt's postcode area, then every
//   forecourt's diesel price, a few batches of 500 per run so no run is long.
// - Every 15 minutes in between, only the prices that changed.
//
// The working copies (each forecourt's area and price) live server-side in
// fuelSync/*, stored as one JSON string per document so a refresh costs a
// handful of reads and writes rather than one per forecourt. Only the medians
// are published: Fuel Finder's terms forbid redistributing raw prices.
//
// A lease on fuelSync/state stops two runs working at once. A failed call
// backs off (5 minutes, or an hour if the credentials were refused) and the
// refresh carries on from the same batch.

export const FUEL_FULL_EVERY_MS = 24 * 60 * 60 * 1000;
export const FUEL_INCREMENTAL_EVERY_MS = 15 * 60 * 1000;
const LEASE_MS = 3 * 60 * 1000;
const BATCHES_PER_RUN = 3;
const INCREMENTAL_MAX_BATCHES = 5;
// Changes are asked for from a little before the last check, so nothing that
// landed during it is missed.
const INCREMENTAL_OVERLAP_MS = 2 * 60 * 1000;

export type FuelSyncOutcome = 'off' | 'idle' | 'busy' | 'areas' | 'prices' | 'incremental' | 'failed';

interface FuelSyncState {
  phase: 'idle' | 'areas' | 'prices';
  batch: number;
  fullStartedAt?: string;
  lastFullAt?: string;
  lastIncrementalAt?: string;
  leaseUntil?: string;
  lastError?: string;
  lastErrorAt?: string;
}

export interface FuelSyncDeps {
  store: DataStore;
  fuelPrices: FuelPriceSource | null;
  now(): string;
  newId(prefix: string): string;
}

// Forecourt ids are 64 hex characters; the first 16 are plenty to tell
// ~8,000 forecourts apart, and keep the working copies small.
const key = (nodeId: string): string => nodeId.slice(0, 16);

type Areas = Record<string, string>; // forecourt → postcode area (open forecourts only)
type Prices = Record<string, number>; // forecourt → diesel pence per litre

const readMap = <T>(doc: DocData | null): T => (doc !== null && typeof doc.json === 'string' ? (JSON.parse(doc.json) as T) : ({} as T));
const mapDoc = (value: object, now: string): DocData => ({ json: JSON.stringify(value), updatedAt: now });

const ms = (iso: string | undefined): number => (iso === undefined ? 0 : Date.parse(iso));

type Job = { kind: 'areas' | 'prices'; batch: number } | { kind: 'incremental'; since: string; startedAt: string };

export async function runFuelSync(deps: FuelSyncDeps): Promise<FuelSyncOutcome> {
  const source = deps.fuelPrices;
  if (source === null) return 'off';
  const now = deps.now();
  const nowMs = Date.parse(now);

  // 1. Claim the lease and decide what this run does.
  const job = await deps.store.runTransaction(async (tx): Promise<Job | 'idle' | 'busy'> => {
    const state = ((await tx.get(fuelSyncDoc('state'))) as FuelSyncState | null) ?? { phase: 'idle', batch: 1 };
    if (ms(state.leaseUntil) > nowMs) return 'busy';
    let next: FuelSyncState;
    let job: Job;
    if (state.phase === 'areas' || state.phase === 'prices') {
      job = { kind: state.phase, batch: state.batch };
      next = { ...state };
    } else if (nowMs - ms(state.lastFullAt) >= FUEL_FULL_EVERY_MS) {
      job = { kind: 'areas', batch: 1 };
      next = { ...state, phase: 'areas', batch: 1, fullStartedAt: now };
    } else if (nowMs - ms(state.lastIncrementalAt) >= FUEL_INCREMENTAL_EVERY_MS) {
      job = {
        kind: 'incremental',
        since: new Date(ms(state.lastIncrementalAt) - INCREMENTAL_OVERLAP_MS).toISOString(),
        startedAt: now,
      };
      next = { ...state };
    } else {
      return 'idle';
    }
    tx.write({ kind: 'set', path: fuelSyncDoc('state'), data: { ...next, leaseUntil: new Date(nowMs + LEASE_MS).toISOString() } });
    return job;
  });
  if (job === 'idle' || job === 'busy') return job;

  try {
    if (job.kind === 'incremental') {
      const changed: Prices = {};
      for (let batch = 1; batch <= INCREMENTAL_MAX_BATCHES; batch++) {
        const rows = await source.prices(batch, job.since);
        if (rows === null || rows.length === 0) break;
        for (const r of rows) if (r.dieselPence !== null) changed[key(r.nodeId)] = r.dieselPence;
      }
      await deps.store.runTransaction(async (tx) => {
        const state = (await tx.get(fuelSyncDoc('state'))) as FuelSyncState | null;
        const areas = readMap<Areas>(await tx.get(fuelSyncDoc('areas')));
        const prices = { ...readMap<Prices>(await tx.get(fuelSyncDoc('prices'))), ...changed };
        tx.write({ kind: 'set', path: fuelSyncDoc('prices'), data: mapDoc(prices, now) });
        writeIndex(tx, areas, prices, now);
        tx.write({
          kind: 'set',
          path: fuelSyncDoc('state'),
          data: { ...stripLease(state), lastIncrementalAt: job.startedAt } as DocData,
        });
      });
      return 'incremental';
    }

    // A full refresh, a few batches at a time.
    const collected: Areas | Prices = {};
    let batch = job.batch;
    let finished = false;
    for (let i = 0; i < BATCHES_PER_RUN; i++, batch++) {
      if (job.kind === 'areas') {
        const rows = await source.forecourts(batch);
        if (rows === null) {
          finished = true;
          break;
        }
        for (const f of rows) {
          const area = f.open && f.postcode !== null ? postcodeArea(f.postcode) : null;
          if (area !== null) (collected as Areas)[key(f.nodeId)] = area;
        }
      } else {
        const rows = await source.prices(batch);
        if (rows === null) {
          finished = true;
          break;
        }
        for (const r of rows) if (r.dieselPence !== null) (collected as Prices)[key(r.nodeId)] = r.dieselPence;
      }
    }

    await deps.store.runTransaction(async (tx) => {
      const state = ((await tx.get(fuelSyncDoc('state'))) as FuelSyncState | null) ?? { phase: job.kind, batch: 1 };
      const nextName = job.kind === 'areas' ? 'areasNext' : 'pricesNext';
      // Batch 1 starts a fresh copy; later batches add to it.
      const soFar = job.batch === 1 ? {} : readMap<Record<string, unknown>>(await tx.get(fuelSyncDoc(nextName)));
      const merged = { ...soFar, ...collected };
      const areasNow = job.kind === 'prices' && finished ? readMap<Areas>(await tx.get(fuelSyncDoc('areas'))) : null;
      if (!finished) {
        tx.write({ kind: 'set', path: fuelSyncDoc(nextName), data: mapDoc(merged, now) });
        tx.write({ kind: 'set', path: fuelSyncDoc('state'), data: { ...stripLease(state), phase: job.kind, batch } as DocData });
        return;
      }
      if (job.kind === 'areas') {
        tx.write({ kind: 'set', path: fuelSyncDoc('areas'), data: mapDoc(merged, now) });
        tx.write({ kind: 'set', path: fuelSyncDoc('areasNext'), data: mapDoc({}, now) });
        tx.write({ kind: 'set', path: fuelSyncDoc('state'), data: { ...stripLease(state), phase: 'prices', batch: 1 } as DocData });
        return;
      }
      const prices = merged as Prices;
      tx.write({ kind: 'set', path: fuelSyncDoc('prices'), data: mapDoc(prices, now) });
      tx.write({ kind: 'set', path: fuelSyncDoc('pricesNext'), data: mapDoc({}, now) });
      const index = writeIndex(tx, areasNow ?? {}, prices, now);
      const startedAt = state.fullStartedAt ?? now;
      tx.write({
        kind: 'set',
        path: fuelSyncDoc('state'),
        data: { ...stripLease(state), phase: 'idle', batch: 1, lastFullAt: startedAt, lastIncrementalAt: startedAt } as DocData,
      });
      const auditId = deps.newId('audit');
      tx.write({
        kind: 'create',
        path: auditDoc(auditId),
        data: {
          auditId,
          action: 'syncFuelIndex',
          actorId: 'system',
          at: now,
          source: 'system',
          forecourts: index?.forecourts ?? 0,
          ukMedianPence: index?.ukMedianPence ?? null,
        },
      });
    });
    return job.kind;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const recoverable = (error as { recoverable?: boolean }).recoverable !== false;
    const backOff = recoverable ? 5 * 60 * 1000 : 60 * 60 * 1000;
    await deps.store.runTransaction(async (tx) => {
      const state = (await tx.get(fuelSyncDoc('state'))) as FuelSyncState | null;
      tx.write({
        kind: 'set',
        path: fuelSyncDoc('state'),
        data: {
          ...(state ?? { phase: 'idle', batch: 1 }),
          leaseUntil: new Date(nowMs + backOff).toISOString(),
          lastError: message,
          lastErrorAt: now,
        } as DocData,
      });
    });
    return 'failed';
  }
}

function stripLease(state: FuelSyncState | null): Omit<FuelSyncState, 'leaseUntil' | 'lastError' | 'lastErrorAt'> {
  const rest: FuelSyncState = { ...(state ?? { phase: 'idle', batch: 1 }) };
  delete rest.leaseUntil;
  delete rest.lastError;
  delete rest.lastErrorAt;
  return rest;
}

// Publish the medians. Only forecourts known to be open (they have an area)
// count. Writes nothing if there is nothing to publish yet.
function writeIndex(
  tx: { write(op: { kind: 'set'; path: string; data: DocData }): void },
  areas: Areas,
  prices: Prices,
  now: string
): FuelIndex | null {
  const rows = Object.entries(prices)
    .filter(([k]) => areas[k] !== undefined)
    .map(([k, dieselPence]) => ({ area: areas[k] ?? null, dieselPence }));
  const index = buildFuelIndex(rows, now);
  if (index !== null) tx.write({ kind: 'set', path: fuelIndexDoc(), data: { ...index } as unknown as DocData });
  return index;
}
