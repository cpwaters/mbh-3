import { z } from 'zod';
import type { FuelForecourt, FuelForecourtPrice } from '@mbh/domain';

// The wire shapes of the UK Government Fuel Finder "information recipient"
// API (https://www.fuel-finder.service.gov.uk/api/v1/…). Rows come back as a
// bare array (live, 2026-11-30); the published spec wraps them in {data}, so
// both are accepted. The spec types price as a string, the service sends a
// number: both are accepted. Fuel types arrive as B7_STANDARD (live) or
// B7_Standard (the guide). Only the fields we keep are validated.

const rows = <T extends z.ZodTypeAny>(row: T) =>
  z.union([z.array(row), z.object({ data: z.array(row) }).transform((o) => o.data)]);

const forecourtSchema = z.object({
  node_id: z.string().min(1),
  temporary_closure: z.boolean().nullish(),
  permanent_closure: z.boolean().nullish(),
  is_motorway_service_station: z.boolean().nullish(),
  location: z.object({ postcode: z.string().nullish() }).nullish(),
});

const priceSchema = z.object({
  node_id: z.string().min(1),
  fuel_prices: z
    .array(
      z.object({
        fuel_type: z.string(),
        price: z.union([z.number(), z.string()]).nullish(),
      })
    )
    .nullish(),
});

const tokenSchema = z.object({
  success: z.boolean().optional(),
  data: z.object({
    access_token: z.string().min(1),
    expires_in: z.number().int().positive().optional(),
    refresh_token: z.string().optional(),
  }),
});

export type Parsed<T> = { ok: true; value: T } | { ok: false; message: string };

function fail(error: z.ZodError, what: string): { ok: false; message: string } {
  const first = error.issues[0];
  return { ok: false, message: `Unexpected Fuel Finder ${what} shape: ${first?.path.join('.') ?? ''} ${first?.message ?? 'invalid'}`.trim() };
}

export function parseFuelToken(json: unknown): Parsed<{ accessToken: string; expiresInSeconds: number }> {
  const parsed = tokenSchema.safeParse(json);
  if (!parsed.success) return fail(parsed.error, 'token');
  return { ok: true, value: { accessToken: parsed.data.data.access_token, expiresInSeconds: parsed.data.data.expires_in ?? 3600 } };
}

export function parseFuelForecourts(json: unknown): Parsed<FuelForecourt[]> {
  const parsed = rows(forecourtSchema).safeParse(json);
  if (!parsed.success) return fail(parsed.error, 'forecourt');
  return {
    ok: true,
    value: parsed.data.map((f) => ({
      nodeId: f.node_id,
      postcode: f.location?.postcode?.trim() || null,
      open: f.temporary_closure !== true && f.permanent_closure !== true,
      motorway: f.is_motorway_service_station === true,
    })),
  };
}

export function parseFuelPrices(json: unknown): Parsed<FuelForecourtPrice[]> {
  const parsed = rows(priceSchema).safeParse(json);
  if (!parsed.success) return fail(parsed.error, 'price');
  return {
    ok: true,
    value: parsed.data.map((f) => {
      const b7 = (f.fuel_prices ?? []).find((p) => p.fuel_type.toUpperCase() === 'B7_STANDARD');
      const pence = b7?.price === undefined || b7.price === null ? NaN : Number(b7.price);
      return { nodeId: f.node_id, dieselPence: Number.isFinite(pence) ? pence : null };
    }),
  };
}
