import { buildFuelIndex, postcodeArea } from '@mbh/domain';
import { FuelFinderSource } from '@mbh/provider-fuel-finder';

// Run BY HAND (never in CI), against the LIVE Fuel Finder API:
//   FUEL_FINDER_CLIENT_ID=… FUEL_FINDER_CLIENT_SECRET=… pnpm --filter @mbh/labs fuel-finder
// Fetches the first batch of forecourts and of prices through the real
// adapter (so the wire parsers are exercised against live data), and prints
// the index those would make. Add FUEL_FINDER_ALL=1 to walk every batch
// (about 30 requests) and print the whole UK index. Credentials and tokens
// are never printed; nor are individual forecourt prices.

async function main(): Promise<void> {
  const clientId = process.env.FUEL_FINDER_CLIENT_ID ?? '';
  const clientSecret = process.env.FUEL_FINDER_CLIENT_SECRET ?? '';
  if (clientId === '' || clientSecret === '') {
    console.error('Set FUEL_FINDER_CLIENT_ID and FUEL_FINDER_CLIENT_SECRET in your own shell. Never paste them into a chat.');
    process.exit(1);
  }
  const all = process.env.FUEL_FINDER_ALL === '1';
  const src = new FuelFinderSource({ clientId, clientSecret });

  const areas = new Map<string, string | null>();
  let forecourts = 0;
  for (let batch = 1; ; batch++) {
    const rows = await src.forecourts(batch);
    if (rows === null) break;
    forecourts += rows.length;
    for (const f of rows) areas.set(f.nodeId, f.open && f.postcode !== null ? postcodeArea(f.postcode) : null);
    console.log(`forecourts batch ${batch}: ${rows.length} (${rows.filter((f) => !f.open).length} shut, ${rows.filter((f) => f.motorway).length} motorway)`);
    if (!all) break;
  }

  const rows: { area: string | null; dieselPence: number }[] = [];
  let priced = 0;
  for (let batch = 1; ; batch++) {
    const prices = await src.prices(batch);
    if (prices === null) break;
    priced += prices.length;
    for (const p of prices) {
      if (p.dieselPence === null || !areas.has(p.nodeId)) continue;
      rows.push({ area: areas.get(p.nodeId) ?? null, dieselPence: p.dieselPence });
    }
    console.log(`prices batch ${batch}: ${prices.length} (${prices.filter((p) => p.dieselPence !== null).length} with diesel)`);
    if (!all) break;
  }

  const index = buildFuelIndex(rows, new Date().toISOString());
  console.log(`\n${forecourts} forecourts, ${priced} priced, ${rows.length} matched with diesel`);
  if (index === null) {
    console.error('✗ No index could be built.');
    process.exit(1);
  }
  console.log(`UK median diesel: ${index.ukMedianPence}p a litre over ${index.forecourts} forecourts`);
  const top = Object.entries(index.areas).sort(([, a], [, b]) => b.count - a.count).slice(0, 12);
  for (const [area, p] of top) console.log(`  ${area.padEnd(3)} ${p.medianPence.toFixed(1)}p  (${p.count})`);
  console.log('\n✓ Fuel Finder responses map cleanly.');
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
