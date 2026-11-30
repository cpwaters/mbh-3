import type { FuelForecourt, FuelForecourtPrice } from '@mbh/domain';
import { type FuelPriceSource, FuelPriceSourceError } from '@mbh/provider-interfaces';
import { parseFuelForecourts, parseFuelPrices, parseFuelToken } from '@mbh/wire';

// The ONLY place the UK Government Fuel Finder API is called. A token is got
// with the client id and secret (JSON body, not form-encoded, despite the
// prose guide) and kept until a minute before it expires. Data comes 500
// forecourts a batch; a batch past the end answers 404. Shape validation and
// mapping live in @mbh/wire; this is transport, the token and error
// classification. Credentials never appear in an error message.
export interface HttpResponse {
  status: number;
  json(): Promise<unknown>;
}
export type FetchLike = (
  url: string,
  init: { method: 'GET' | 'POST'; headers: Record<string, string>; body?: string }
) => Promise<HttpResponse>;

export const FUEL_FINDER_URL = 'https://www.fuel-finder.service.gov.uk';

export interface FuelFinderOptions {
  clientId: string;
  clientSecret: string;
  baseUrl?: string;
  fetch?: FetchLike;
  nowMs?: () => number;
}

// 2026-11-30T19:33:15.123Z → "2026-11-30 19:33:15", the form the service takes.
export function fuelFinderTimestamp(iso: string): string {
  return iso.slice(0, 19).replace('T', ' ');
}

export class FuelFinderSource implements FuelPriceSource {
  private readonly baseUrl: string;
  private readonly doFetch: FetchLike;
  private readonly nowMs: () => number;
  private token: { value: string; expiresAtMs: number } | null = null;

  constructor(private readonly options: FuelFinderOptions) {
    this.baseUrl = (options.baseUrl ?? FUEL_FINDER_URL).replace(/\/+$/, '');
    this.doFetch = options.fetch ?? ((url, init) => fetch(url, init));
    this.nowMs = options.nowMs ?? Date.now;
  }

  async forecourts(batch: number): Promise<FuelForecourt[] | null> {
    const json = await this.get(`/api/v1/pfs?batch-number=${batch}`);
    if (json === null) return null;
    const out = parseFuelForecourts(json);
    if (!out.ok) throw new FuelPriceSourceError(out.message, false);
    return out.value;
  }

  async prices(batch: number, since?: string): Promise<FuelForecourtPrice[] | null> {
    const query = `batch-number=${batch}${
      since !== undefined ? `&effective-start-timestamp=${encodeURIComponent(fuelFinderTimestamp(since))}` : ''
    }`;
    const json = await this.get(`/api/v1/pfs/fuel-prices?${query}`);
    if (json === null) return null;
    const out = parseFuelPrices(json);
    if (!out.ok) throw new FuelPriceSourceError(out.message, false);
    return out.value;
  }

  private async accessToken(): Promise<string> {
    if (this.token !== null && this.nowMs() < this.token.expiresAtMs) return this.token.value;
    const res = await this.call(`${this.baseUrl}/api/v1/oauth/generate_access_token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ client_id: this.options.clientId, client_secret: this.options.clientSecret }),
    });
    if (res.status === 400 || res.status === 401 || res.status === 403) {
      throw new FuelPriceSourceError(`Fuel Finder refused the client id and secret (HTTP ${res.status})`, false);
    }
    if (res.status !== 200) {
      throw new FuelPriceSourceError(`Fuel Finder token request returned HTTP ${res.status}`, res.status === 429 || res.status >= 500);
    }
    const out = parseFuelToken(await this.json(res));
    if (!out.ok) throw new FuelPriceSourceError(out.message, false);
    this.token = { value: out.value.accessToken, expiresAtMs: this.nowMs() + (out.value.expiresInSeconds - 60) * 1000 };
    return out.value.accessToken;
  }

  // GET with the token. null: no such batch. A 401 drops the token and tries
  // once more with a fresh one.
  private async get(path: string, retried = false): Promise<unknown> {
    const token = await this.accessToken();
    const res = await this.call(`${this.baseUrl}${path}`, {
      method: 'GET',
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
    });
    if (res.status === 404) return null;
    if (res.status === 401 && !retried) {
      this.token = null;
      return this.get(path, true);
    }
    if (res.status !== 200) {
      throw new FuelPriceSourceError(`Fuel Finder returned HTTP ${res.status}`, res.status === 429 || res.status >= 500);
    }
    return this.json(res);
  }

  private async call(url: string, init: Parameters<FetchLike>[1]): Promise<HttpResponse> {
    try {
      return await this.doFetch(url, init);
    } catch (cause) {
      throw new FuelPriceSourceError(`Fuel Finder request failed: ${String(cause)}`);
    }
  }

  private async json(res: HttpResponse): Promise<unknown> {
    try {
      return await res.json();
    } catch (cause) {
      throw new FuelPriceSourceError(`Fuel Finder response was not JSON: ${String(cause)}`);
    }
  }
}
