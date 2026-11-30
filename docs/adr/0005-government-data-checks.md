# ADR-0005: Government data checks: DVLA, Companies House and Fuel Finder

## Status

Accepted. Phase 1a (DVLA vehicle check on add, Re-check, founder "check
all") built behind the `vehicleChecks` switch. The rest is planned, in this
order: scheduled re-checks and a carrier-level badge for shippers (1b/1c),
Companies House (2), fuel cost per load from Fuel Finder (3), and DVLA Access
to Driver Data (4), once the founder has a DVLA contract.

## Context

Everything carriers and shippers tell the marketplace is self-declared:
plates, company numbers, licence numbers, ADR certificates. Government
registers can confirm some of it for free or at low cost. They are third
parties like any other, so non-negotiables 4 and 6 apply: one provider package
per vendor behind an interface, and calls made only from the drain.

DVLA lists six APIs. They fit as follows:

- **Vehicle Enquiry Service (VES)**: tax, MOT, SORN, scrapped or exported
  for a plate, with no personal data. Free, with an API key, at 2 requests a
  second. Used.
- **Access to Driver Data (ADD)**: licence categories, points, CPC and tacho
  card. Needs a contract, a direct debit at 60p per check, and a signed D906
  declaration from each driver. It must not be used for identity checks.
  Phase 4.
- **Authentication API**: only for ADD and KADOE.
- **KADOE**, **Driving Licence Renewal** and **Print Request**: not used.
  KADOE (keeper at date of event) is for DVLA-approved purposes such as
  parking enforcement, which a marketplace has no claim to. Renewal is for
  counter partners such as the Post Office. Print is for government
  departments.

## Decision

1. **Warn, don't block.** A failed check shows a warning to the company and
   withholds the "checked" tick. Nobody is stopped from posting or accepting.
   Blocking can come later behind its own switch, the way the ADR certificate
   gate works today.
2. **Store the register's answer, not a verdict.** The drain writes what DVLA
   said (`vehicle.dvla`). The warnings are worked out when shown
   (`vehicleCheckIssues`), so an expiry date passing changes the warning
   without another call.
3. **Keep the minimum.** VES returns no personal data. A registration still
   counts as sensitive (ICO), so it goes in the request body, never a URL,
   and is left out of error messages and the audit trail. For ADD (phase 4),
   only what a check needs will be kept: categories and expiry dates, points
   total, and CPC and tacho expiry. Not endorsement detail, not the address.
4. **Fuel Finder: an index, not raw data.** Its terms forbid redistributing
   raw data. The drain will keep forecourt prices server-side only, and
   publish averages per postcode area plus a UK average for the browser's
   fuel-cost estimate, credited "Fuel prices: UK Government Fuel Finder".
5. **Each check is behind a feature switch and fails closed.** No key on the
   server means the provider is null, and a queued check fails, saying so.
6. **Still two functions.** Recurring work (re-checks, the fuel index) runs
   inside the one-minute drain.

## Consequences

- The DataStore query interface only supports exact-match filters, so
  "re-check every vehicle due before now" needs either a range query added
  to the interface (and its contract suite) or a day-keyed schedule. That is
  phase 1b.
- The Vehicle Enquiry Service spec and its test responses disagree on some
  field names. The parser accepts both until `labs/dvla-ves.ts` against the
  live service settles it.
