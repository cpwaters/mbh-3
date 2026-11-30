# Runbook: government data checks

Secrets in this runbook go only into your own shell and GitHub's secret
store. Never put them in a chat, an issue, a commit or a file in the repo.
The way that has worked: save a key to a private file in your own Terminal,
and let Claude pipe it into `gh secret set` without displaying it:

    read -s "k?Key: " && printf %s "$k" > ~/.mbh-key && chmod 600 ~/.mbh-key && unset k && echo saved

## DVLA vehicle checks (Vehicle Enquiry Service)

What it does: every vehicle a company adds is checked with DVLA: tax, MOT,
SORN, scrapped or exported. Problems show on the vehicle's card as warnings.
Nobody is blocked.

1. **Register** at https://register-for-ves.driver-vehicle-licensing.api.gov.uk.
   - Purpose: "New service or product". Say that it checks hauliers' vehicles
     on a freight marketplace.
   - Tick that you want the test environment as well.
   - DVLA emails the key within a few working days. One key per company.
2. **Try the key** in your own shell (test service, DVLA's test plates):

       DVLA_VES_API_KEY=… pnpm --filter @mbh/labs dvla-ves

3. **Give the server the key:** GitHub → Settings → Secrets and variables →
   Actions → New repository secret, named `DVLA_VES_API_KEY`.
   - To point the server at DVLA's test service instead of live, also add the
     repository **variable** `DVLA_VES_BASE_URL` =
     `https://uat.driver-vehicle-licensing.api.gov.uk/vehicle-enquiry`.
     Delete the variable to go live.
4. **Re-run the `ci` workflow** on main so the deploy picks it up. The deploy
   log says "drain -> DVLA vehicle checks configured".
5. **Switch it on:** /app/admin → Features → DVLA vehicle checks.
6. **Check the fleets already added:** /app/admin → Tools → Check all
   vehicles. Each press queues up to 100; press again if it says there are
   more.

A key unused for 90 days is deleted by DVLA. If checks start failing with
"DVLA refused the API key", ask DVLA (dvlaapiaccess@dvla.gov.uk) for a new
one and replace the secret.

## Still to come

Companies House, fuel cost per load (Fuel Finder) and DVLA driver licence
checks: see docs/adr/0005-government-data-checks.md for the plan.
