# Runbook: diesel prices and the minimum load price

Secrets go only into your own shell and GitHub's secret store, never into a
chat, an issue or the repo.

1. **Credentials.** You need a Fuel Finder "information recipient" client ID
   and secret, from https://www.developer.fuel-finder.service.gov.uk
   (GOV.UK One Login).
2. **Try them** in your own shell:

       FUEL_FINDER_CLIENT_ID=… FUEL_FINDER_CLIENT_SECRET=… pnpm --filter @mbh/labs fuel-finder

   Add `FUEL_FINDER_ALL=1` to walk every batch and see the UK median.
3. **Give them to the server:** GitHub → Settings → Secrets and variables →
   Actions, as the repository secrets `FUEL_FINDER_CLIENT_ID` and
   `FUEL_FINDER_CLIENT_SECRET`. Re-run the `ci` workflow. The deploy log says
   "drain -> Fuel Finder configured".
4. **Wait about 15 minutes** for the first full refresh: around 12 runs of
   the one-minute drain. Activity in the back office then shows
   "syncFuelIndex" with the number of forecourts.
5. **Switch it on:** /app/admin → Features → Minimum load price (fuel cost).
   Shippers then have to pick one vehicle size, and see the minimum as they
   fill in Create Load.

If Fuel Finder refuses the credentials, the drain backs off for an hour at a
time. Check them with step 2.

How the minimum is worked out: docs/adr/0006-minimum-load-price.md.
