import { describe, expect, it } from 'vitest';
import { FuelFinderSource, fuelFinderTimestamp, type FetchLike } from './index.js';

type Call = { url: string; init: Parameters<FetchLike>[1] };

function fake(handler: (url: string, init: Call['init']) => { status: number; body?: unknown }) {
  const calls: Call[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, init });
    const { status, body } = handler(url, init);
    return { status, json: async () => body };
  };
  return { fetch, calls };
}

const TOKEN = { success: true, data: { access_token: 'tok-1', token_type: 'Bearer', expires_in: 3600 } };

describe('FuelFinderSource', () => {
  it('gets a token with the id and secret in a JSON body, then reads a batch with it', async () => {
    const f = fake((url) =>
      url.endsWith('/generate_access_token')
        ? { status: 200, body: TOKEN }
        : { status: 200, body: [{ node_id: 'n1', fuel_prices: [{ fuel_type: 'B7_STANDARD', price: 141.9 }] }] }
    );
    const src = new FuelFinderSource({ clientId: 'id', clientSecret: 'secret', baseUrl: 'https://ff.test', fetch: f.fetch });
    expect(await src.prices(1, '2026-11-30T19:33:15.123Z')).toEqual([{ nodeId: 'n1', dieselPence: 141.9 }]);
    expect(JSON.parse(f.calls[0]?.init.body ?? '')).toEqual({ client_id: 'id', client_secret: 'secret' });
    expect(f.calls[1]?.url).toBe('https://ff.test/api/v1/pfs/fuel-prices?batch-number=1&effective-start-timestamp=2026-11-30%2019%3A33%3A15');
    expect(f.calls[1]?.init.headers.authorization).toBe('Bearer tok-1');
  });

  it('keeps the token until a minute before it runs out', async () => {
    let now = 0;
    const f = fake((url) => (url.endsWith('/generate_access_token') ? { status: 200, body: TOKEN } : { status: 200, body: [] }));
    const src = new FuelFinderSource({ clientId: 'id', clientSecret: 's', fetch: f.fetch, nowMs: () => now });
    await src.forecourts(1);
    now = 3_000_000; // 50 minutes
    await src.forecourts(2);
    expect(f.calls.filter((c) => c.url.endsWith('/generate_access_token'))).toHaveLength(1);
    now = 3_600_000; // past expiry less a minute
    await src.forecourts(3);
    expect(f.calls.filter((c) => c.url.endsWith('/generate_access_token'))).toHaveLength(2);
  });

  it('reads a batch past the end as none', async () => {
    const f = fake((url) => (url.endsWith('/generate_access_token') ? { status: 200, body: TOKEN } : { status: 404, body: { success: false } }));
    expect(await new FuelFinderSource({ clientId: 'id', clientSecret: 's', fetch: f.fetch }).forecourts(40)).toBeNull();
  });

  it('gives up on refused credentials, retries rate limits and outages', async () => {
    const refused = fake(() => ({ status: 401, body: {} }));
    await expect(new FuelFinderSource({ clientId: 'id', clientSecret: 's', fetch: refused.fetch }).forecourts(1)).rejects.toMatchObject({
      recoverable: false,
    });
    for (const status of [429, 503]) {
      const busy = fake((url) => (url.endsWith('/generate_access_token') ? { status: 200, body: TOKEN } : { status }));
      await expect(new FuelFinderSource({ clientId: 'id', clientSecret: 's', fetch: busy.fetch }).prices(1)).rejects.toMatchObject({
        recoverable: true,
      });
    }
  });

  it('never puts the credentials in an error message', async () => {
    const fetch: FetchLike = async () => {
      throw new Error('socket hang up');
    };
    const err: unknown = await new FuelFinderSource({ clientId: 'the-id', clientSecret: 'the-secret', fetch }).prices(1).then(
      () => null,
      (e: unknown) => e
    );
    expect(String((err as Error).message)).not.toMatch(/the-id|the-secret/);
  });

  it('formats a since time the way the service takes it', () => {
    expect(fuelFinderTimestamp('2026-11-30T19:33:15.123Z')).toBe('2026-11-30 19:33:15');
  });
});
