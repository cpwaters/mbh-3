# Map tiles (self-hosted UK map)

The goal: every map in the app draws its background from one file of UK map
data that we serve ourselves, so no map company sees users' IP addresses or
where they are looking. The browser reads small byte ranges of the file and
draws streets and places itself (protomaps-leaflet).

## Where the file lives

- **Address:** `https://storage.googleapis.com/mybackhaul-app-maptiles/uk.pmtiles`
- **Bucket:** a public bucket in London, holding nothing else. It is set up in
  Terraform (`infrastructure/environments/production/maptiles.tf`).
- **Who can read it:** anyone, because it is only OpenStreetMap data. Browsers
  may read it from the app's own pages only (CORS).
- **Who can write it:** only the deploy account.

**Why not Firebase:**
- **Hosting:** a first attempt (#84) put the file on Firebase Hosting. Hosting
  answered 503 to plain range requests and compressed the rest, so every map
  went blank. It was reverted in #87.
- **Firebase Storage:** that bucket is in the US and holds private
  proof-of-delivery photos, so it must never be made public.

## Setting it up (once)

1. **Create the bucket.** In `infrastructure/environments/production`, run:

   ```
   terraform apply -target=google_storage_bucket.maptiles \
     -target=google_storage_bucket_iam_member.maptiles_public_read \
     -target=google_storage_bucket_iam_member.maptiles_deployer_write
   ```

   (A plain `terraform apply` also works.)
2. **Upload the map.** On GitHub, go to Actions → **Map tiles** → Run workflow. It
   cuts the UK from the newest Protomaps build (zoom 0–14, about 1.4 GB) and
   uploads it. It then checks that the file comes back as a 206 range response,
   uncompressed, with CORS for the site, and starting `PMTiles`.
3. **The app reads the file.** `MAP_TILES_URL` in
   `apps/web/src/app/BaseMap.tsx` points at it. After every deploy,
   `pnpm smoke:prod` checks it is still served correctly, and fails the deploy
   loudly if not.

For local development, set `PUBLIC_MAP_TILES_URL` to point at another file
if needed. The bucket's CORS only lets the live site read the real one, so
local maps show markers on a plain background.

## Refreshing the map data

Run the **Map tiles** workflow again; once or twice a year is plenty. It
uploads under a temporary name and then moves the file into place, so users
never read half a file. Browsers may keep the old copy for up to a day.

## Credit

The map data is © OpenStreetMap contributors (ODbL), credited in each map's
corner along with Protomaps.
