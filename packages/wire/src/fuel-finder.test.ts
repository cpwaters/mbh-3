import { describe, expect, it } from 'vitest';
import { parseFuelForecourts, parseFuelPrices, parseFuelToken } from './fuel-finder.js';

// Rows shaped like the live service's (2026-11-30) and the published spec's.
describe('Fuel Finder parsers', () => {
  it('reads the token from the success envelope', () => {
    expect(
      parseFuelToken({ success: true, data: { access_token: 'abc', token_type: 'Bearer', expires_in: 3600, refresh_token: 'r', refresh_token_expires_in: 172800 }, message: 'Operation successful' })
    ).toEqual({ ok: true, value: { accessToken: 'abc', expiresInSeconds: 3600 } });
    expect(parseFuelToken({ success: false, message: 'client_id or client_secret missing or invalid' })).toMatchObject({ ok: false });
  });

  it('reads forecourts from a bare array or a data wrapper, and marks closures', () => {
    const row = {
      node_id: 'n1',
      trading_name: 'PONTYPOOL SUPERSTORE',
      temporary_closure: false,
      permanent_closure: false,
      permanent_closure_date: null,
      is_motorway_service_station: false,
      location: { postcode: 'NP4 6JU', latitude: 51.7, longitude: -3.04 },
    };
    const closed = { ...row, node_id: 'n2', temporary_closure: true, is_motorway_service_station: true };
    const expected = [
      { nodeId: 'n1', postcode: 'NP4 6JU', open: true, motorway: false },
      { nodeId: 'n2', postcode: 'NP4 6JU', open: false, motorway: true },
    ];
    expect(parseFuelForecourts([row, closed])).toEqual({ ok: true, value: expected });
    expect(parseFuelForecourts({ data: [row, closed] })).toEqual({ ok: true, value: expected });
  });

  it('takes standard diesel, whether the price is a number or a string and however B7 is capitalised', () => {
    expect(
      parseFuelPrices([
        { node_id: 'a', fuel_prices: [{ fuel_type: 'E10', price: 132.9 }, { fuel_type: 'B7_STANDARD', price: 141.9 }] },
        { node_id: 'b', fuel_prices: [{ fuel_type: 'B7_Standard', price: '204.9' }] },
        { node_id: 'c', fuel_prices: [{ fuel_type: 'E5', price: 159.9 }] },
      ])
    ).toEqual({
      ok: true,
      value: [
        { nodeId: 'a', dieselPence: 141.9 },
        { nodeId: 'b', dieselPence: 204.9 },
        { nodeId: 'c', dieselPence: null },
      ],
    });
  });

  it('refuses something that is not a list of forecourts', () => {
    expect(parseFuelPrices({ message: 'nope' })).toMatchObject({ ok: false });
    expect(parseFuelForecourts([{ trading_name: 'no id' }])).toMatchObject({ ok: false });
  });
});
