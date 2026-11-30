import { compactRegistration, type DvlaVehicle } from '@mbh/domain';
import { type VehicleRegistry, VehicleRegistryError } from '@mbh/provider-interfaces';
import { parseVesLookup } from '@mbh/wire';

// The ONLY place DVLA's Vehicle Enquiry Service is called. The key goes in the
// x-api-key header; the plate goes in the body, never the URL, as DVLA asks
// (a registration counts as sensitive under ICO guidance). Shape validation
// and mapping live in @mbh/wire; this is transport + error classification.
export interface HttpResponse {
  status: number;
  json(): Promise<unknown>;
}
export type FetchLike = (
  url: string,
  init: { method: 'POST'; headers: Record<string, string>; body: string }
) => Promise<HttpResponse>;

export const DVLA_VES_LIVE_URL = 'https://driver-vehicle-licensing.api.gov.uk/vehicle-enquiry';
export const DVLA_VES_TEST_URL = 'https://uat.driver-vehicle-licensing.api.gov.uk/vehicle-enquiry';

export interface DvlaVesOptions {
  apiKey: string;
  baseUrl?: string; // DVLA_VES_LIVE_URL unless told otherwise
  fetch?: FetchLike;
}

export class DvlaVesRegistry implements VehicleRegistry {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly doFetch: FetchLike;

  constructor(options: DvlaVesOptions) {
    this.apiKey = options.apiKey;
    this.baseUrl = (options.baseUrl ?? DVLA_VES_LIVE_URL).replace(/\/+$/, '');
    this.doFetch = options.fetch ?? ((url, init) => fetch(url, init));
  }

  async lookup(registration: string): Promise<DvlaVehicle | null> {
    const plate = compactRegistration(registration);
    let res: HttpResponse;
    try {
      res = await this.doFetch(`${this.baseUrl}/v1/vehicles`, {
        method: 'POST',
        headers: { 'x-api-key': this.apiKey, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ registrationNumber: plate }),
      });
    } catch (cause) {
      // The plate is deliberately left out of every message.
      throw new VehicleRegistryError(`DVLA request failed: ${String(cause)}`);
    }

    // 400 here means DVLA will never accept that plate (a typo, or something
    // that is not a UK registration): the same as not found for a carrier.
    if (res.status === 400) return null;
    if (res.status === 401 || res.status === 403) {
      throw new VehicleRegistryError(`DVLA refused the API key (HTTP ${res.status})`, false);
    }
    if (res.status !== 200 && res.status !== 404) {
      throw new VehicleRegistryError(`DVLA returned HTTP ${res.status}`, res.status === 429 || res.status >= 500);
    }

    let json: unknown;
    try {
      json = await res.json();
    } catch (cause) {
      throw new VehicleRegistryError(`DVLA response was not JSON: ${String(cause)}`);
    }
    const out = parseVesLookup(res.status, json);
    if (!out.ok) throw new VehicleRegistryError(out.message, false);
    return out.vehicle;
  }
}
