# Map tiles (self-hosted UK map)

Every map in the app (nearby loads, the route map, live location) draws its
background from one file on our own hosting: `/tiles/uk.pmtiles`. The browser
reads small byte ranges of it and draws streets and places itself
(protomaps-leaflet, `apps/web/src/app/BaseMap.tsx`). No map server is
contacted, so no third party sees a user's IP address or which part of the
country they are looking at.

Before this, maps loaded images from `tile.openstreetmap.org`. That leaked
users' IPs and rough locations to OpenStreetMap, and broke OpenStreetMap's
tile usage policy for apps.

## Where the file comes from

The deploy job (`.github/workflows/ci.yml`) does the following:

1. Restores `maptiles/uk.pmtiles` from the Actions cache (key `maptiles-uk-z14-v1`).
2. On a cache miss, downloads the pinned `pmtiles` tool, checking its SHA-256.
   It then cuts the UK from the newest daily Protomaps build of OpenStreetMap
   (`build.protomaps.com`), at zoom levels up to 14, Scilly to Shetland.
3. Copies the file to `apps/web/dist/tiles/` before `firebase deploy`.
   Firebase only uploads it when its content changes.
4. Checks the live file after the deploy (`pnpm smoke:prod`). It must answer
   a byte-range request with 206, uncompressed, starting `PMTiles`.

## Refreshing the map data

Roads change slowly, so refreshing once or twice a year is plenty. To refresh,
bump the cache key in ci.yml (`maptiles-uk-z14-v1` to `-v2`) and merge. The next
deploy cuts a fresh file. Protomaps keeps only recent builds, so no build date
is pinned.

## If something goes wrong

- **The deploy fails cutting the file:** Protomaps may be unavailable. Re-run
  the job later. The cache normally means this step never runs.
- **The file is over 1.9 GB:** Firebase Hosting's limit is 2 GB a file. Lower
  `MAP_TILES_MAXZOOM` in ci.yml and `MAP_DATA_MAXZOOM` in BaseMap.tsx together,
  and bump the cache key.
- **The smoke check says the file is compressed or not in ranges:** every map
  is blank. Move the file to the Cloud Storage bucket with CORS for Range
  requests, and point `PUBLIC_MAP_TILES_URL` at it.

## Local development

There is no map file locally, so maps show markers on a plain background. To
see real maps, put any `.pmtiles` extract in `apps/web/public/tiles/` and set
`PUBLIC_MAP_TILES_URL=/tiles/<name>.pmtiles`. Don't commit it: the folder is
ignored.

## Credit

The map data is © OpenStreetMap contributors (ODbL), credited in each map's
corner along with Protomaps.
