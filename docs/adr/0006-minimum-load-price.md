# ADR-0006: A minimum load price from the cost of diesel

## Status

Accepted. Built behind the `fuelMinimum` switch, off until the founder turns
it on. Needs the Fuel Finder credentials on the server.

## Context

The founder wants a market where a shipper cannot pay a carrier less than
the fuel the work costs. The UK Government's Fuel Finder (Motor Fuel Price
(Open Data) Regulations 2025) publishes every forecourt's pump prices, so
the cost of diesel is known everywhere, within 30 minutes of a change.

## Decision

1. **What the minimum covers: the loaded leg only.** That is collection to
   delivery. In a backhaul market the carrier is going that way anyway; the
   load is what fills the empty leg.
2. **Vehicle size is compulsory and single.** Van, rigid or artic, so the
   minimum is always for the vehicle the load needs. It uses 9, 25 and 35
   litres per 100 km (about 30, 12 and 8 mpg). These are constants in
   `fuel.ts`.
3. **Diesel price: the median standard diesel (B7) in the collection
   postcode area, motorway services included.** If the area has fewer than
   5 forecourts, the UK median is used instead. A median rather than a mean,
   so a handful of very expensive forecourts can't drag every minimum up.
4. **Rounded up to the next whole pound.**
5. **Where it is enforced:**
   - The form works out the distance from the postcodes as they are typed
     (as before) and no longer lets it be typed over, unless the route can't
     be found. It shows the minimum as the shipper fills in the form, and
     won't send a lower price.
   - `postLoad` checks the same figures on the server.
   - The drain then works out its own route. If the price is more than 10%
     under the minimum on that route (which only happens if the form was
     bypassed), the load is taken off the board (`fuelHold`) until the
     shipper reposts it.
   - The route is never fetched during a request (non-negotiable 6).
6. **The index.** The drain keeps `platformConfig/fuelIndex` (medians only)
   from Fuel Finder: a full refresh once a day, a few batches per one-minute
   run, and the changed prices every 15 minutes. Raw forecourt prices stay
   server-side in `fuelSync/*`, because Fuel Finder's terms forbid
   redistributing them. The form credits "Fuel prices: UK Government Fuel
   Finder".
7. **Fail open on missing data, not on a low price.** With no index yet,
   loads go through unchecked. Once there is one, a low price is refused.

## Consequences

- Existing loads are untouched. Only loads posted while the switch is on
  carry a `fuelFloor` and can be held.
- A shipper on the old short post form (`components/PostLoad.tsx`, no longer
  reachable for shipper-only companies) can't post while the switch is on,
  because it sends no vehicle size or distance.
- The consumption figures are deliberately middle-of-the-road. Making them
  founder settings is a later step.
