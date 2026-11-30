import { describe, expect, it } from 'vitest';
import { DvlaVesRegistry, type FetchLike } from './index.js';

function fake(status: number, body: unknown = {}) {
  const calls: { url: string; init: Parameters<FetchLike>[1] }[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, init });
    return { status, json: async () => body };
  };
  return { fetch, calls };
}

describe('DvlaVesRegistry', () => {
  it('sends the plate without spaces in the body, and the key in x-api-key', async () => {
    const f = fake(200, { make: 'DAF', taxStatus: 'Taxed' });
    const vehicle = await new DvlaVesRegistry({ apiKey: 'k', baseUrl: 'https://dvla.test/vehicle-enquiry/', fetch: f.fetch }).lookup('ab12 cde');
    expect(vehicle).toEqual({ make: 'DAF', taxStatus: 'Taxed' });
    expect(f.calls[0]?.url).toBe('https://dvla.test/vehicle-enquiry/v1/vehicles');
    expect(f.calls[0]?.init.headers['x-api-key']).toBe('k');
    expect(JSON.parse(f.calls[0]?.init.body ?? '')).toEqual({ registrationNumber: 'AB12CDE' });
  });

  it('reads 404 and 400 as no such vehicle', async () => {
    for (const status of [404, 400]) {
      const f = fake(status, { errors: [{ title: 'x' }] });
      expect(await new DvlaVesRegistry({ apiKey: 'k', fetch: f.fetch }).lookup('ER19NFD')).toBeNull();
    }
  });

  it('retries rate limits and DVLA outages, but not a refused key', async () => {
    for (const [status, recoverable] of [[429, true], [500, true], [503, true], [403, false], [401, false]] as const) {
      const f = fake(status);
      await expect(new DvlaVesRegistry({ apiKey: 'k', fetch: f.fetch }).lookup('AB12CDE')).rejects.toMatchObject({ recoverable });
    }
  });

  it('never puts the plate in an error message', async () => {
    const fetch: FetchLike = async () => {
      throw new Error('socket hang up');
    };
    const err: unknown = await new DvlaVesRegistry({ apiKey: 'k', fetch }).lookup('AB12CDE').then(
      () => null,
      (e: unknown) => e
    );
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toMatch(/AB12/);
  });
});
