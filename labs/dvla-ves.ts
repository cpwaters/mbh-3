import { DVLA_VES_LIVE_URL, DVLA_VES_TEST_URL, DvlaVesRegistry } from '@mbh/provider-dvla-ves';
import { parseVesLookup } from '@mbh/wire';

// Run BY HAND (never in CI), against DVLA's Vehicle Enquiry Service:
//   DVLA_VES_API_KEY=… pnpm --filter @mbh/labs dvla-ves            (test service)
//   DVLA_VES_API_KEY=… DVLA_VES_LIVE=1 pnpm --filter @mbh/labs dvla-ves  (live)
// Purpose: see the real response and drift-check our wire schema against it.
// Exits non-zero if a response no longer maps. The key comes from your own
// shell and is never printed.
//
// The test service answers DVLA's published test plates; live answers real ones.
// Neither prints registrations beyond the test plates.

const TEST_PLATES = ['AA19AAA', 'AA19PPP', 'AA19SRN', 'AA19MOT', 'ER19NFD', 'ER19BAD'];

async function main(): Promise<void> {
  const apiKey = process.env.DVLA_VES_API_KEY ?? '';
  if (apiKey === '') {
    console.error('Set DVLA_VES_API_KEY in your own shell. Never paste it into a chat or a file in the repo.');
    process.exit(1);
  }
  const live = process.env.DVLA_VES_LIVE === '1';
  const baseUrl = live ? DVLA_VES_LIVE_URL : DVLA_VES_TEST_URL;
  const plates = live ? (process.env.DVLA_VES_PLATES ?? '').split(',').filter(Boolean) : TEST_PLATES;
  console.log(`DVLA Vehicle Enquiry Service (${live ? 'LIVE' : 'test'}): ${baseUrl}`);

  let drift = false;
  for (const plate of plates) {
    const res = await fetch(`${baseUrl}/v1/vehicles`, {
      method: 'POST',
      headers: { 'x-api-key': apiKey, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ registrationNumber: plate }),
    });
    const raw: unknown = await res.json().catch(() => null);
    const mapped = res.status === 200 || res.status === 404 ? parseVesLookup(res.status, raw) : null;

    console.log(`\n${live ? '(plate hidden)' : plate}  HTTP ${res.status}`);
    console.log('  fields: ', raw !== null && typeof raw === 'object' ? Object.keys(raw).join(', ') : String(raw));
    console.log('  mapped: ', JSON.stringify(mapped));
    if (mapped !== null && !mapped.ok) {
      drift = true;
      console.error(`  ✗ DRIFT: ${mapped.message}`);
    }
    if (res.status === 401 || res.status === 403) {
      console.error('  ✗ DVLA refused the key. Is it for this environment (test vs live)?');
      process.exit(1);
    }
  }

  // The adapter end to end, on the first plate.
  if (plates[0] !== undefined) {
    const viaAdapter = await new DvlaVesRegistry({ apiKey, baseUrl }).lookup(plates[0]);
    console.log('\nadapter:', JSON.stringify(viaAdapter));
  }

  if (drift) {
    console.error('\n✗ DRIFT DETECTED: @mbh/wire no longer matches DVLA responses.');
    process.exit(1);
  }
  console.log('\n✓ DVLA vehicle responses map cleanly.');
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
