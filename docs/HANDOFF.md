# HANDOFF

## Current state

Bootstrap steps 1–3 of docs/reference/architecture.md §11 are complete.

Steps 1–2 (foundation):
- pnpm workspace, TypeScript strict + project references (tsc -b), eslint
  flat config with layer-boundary rules as errors, vitest, CI validate
  workflow (typecheck → lint → test → seed).
- `@mbh/domain`: entities, load + job state machines, ACTIVE_JOB_STATUSES,
  money invariants, structured AppError.
- `@mbh/provider-interfaces`: DataStore contract (batches, updates,
  queries, serialized transactions with CAS + in-transaction query) and
  AuthProvider contract + the reusable DataStore contract suite.
- `@mbh/provider-mocks`: InMemoryDataStore (passes the contract suite) and
  MockAuthProvider (scriptable token → actor).

Step 3 (Action Layer — the one mutation path):
- `@mbh/paths`: the single source of document/collection paths; a test
  pins that no literal collection paths exist in the pure layers.
- `@mbh/auth`: authenticateActor — resolves the actor from a verified
  token at the boundary (never from the payload).
- `@mbh/actions`: dispatch pipeline (validate → authorize → effect + audit
  + idempotency marker, all in ONE transaction), requireMember, buildAuditOp,
  Zod parse adapter, action registry with a pinned idempotent-action set.
  Actions: postLoad (shipper; owner|dispatcher) and acceptLoad (carrier;
  owner|driver — CAS the load, create cross-tenant Job + first event,
  enforce one-active-job-per-driver in the tx). 13 pipeline tests cover
  happy paths, bad payloads, wrong role, disabled member, CAS conflict,
  idempotent replay, cross-action requestId refusal, one-active-job.
- `scripts/seed.ts` rewritten to authenticate + dispatch the real actions.

Step 4 (security rules — defence in depth):
- firebase/firestore.rules: deny-by-default; tenants + members readable by
  active members of the same tenant; loads readable only by the owning
  shipper's members (raw loads are shipper-private; carriers will read a
  public listing projection — a separate collection, not yet built); jobs +
  their append-only events readable by active members of EITHER side; audit
  and idempotency markers never client-readable; ALL client writes denied.
- firebase/firestore.indexes.json: empty — current queries are single-field
  equality (auto-indexed). A composite index goes here when the drain adds
  an ordered+filtered query.
- firebase/rules-tests: 14 tests via @firebase/rules-unit-testing against
  the emulator, explicit allow AND deny per collection. Run with
  `pnpm test:rules` (firebase emulators:exec wraps vitest). Wired into CI
  (adds a JDK + the emulator to the validate job).

Step 5a (job lifecycle + the atomic legal event):
- domain: JobEvidence + validateDeliveryEvidence (PoD needs photo +
  signature + recipient). paths: evidence docs. Actions: collectJob,
  startTransit (plain status+event), deliverJob (PoD evidence + delivered
  status + event in ONE batch). Rules cover jobs/*/evidence. Seed walks the
  full lifecycle and prints the PoD.

Step 5b (offline sync-queue engine — @mbh/offline, a pure zero-dep layer):
- Ports: QueueStorage + DispatchTransport (interfaces; in-memory test
  doubles in testing.ts). SyncQueue: enqueue (offline capture; idempotent
  on requestId; refuses non-idempotent action types via an injected
  allow-list), pendingCount (the "waiting for signal" badge), drain
  (queued → deliver; retry keeps it queued, permanent 4xx → failed and
  auto-retry stops; resends the SAME requestId so the server dedupes).
  Honest states: queued / sending / failed. 11 tests. A real double-count
  bug in attempts was caught by the test and fixed.

Step 5c (browser providers): @mbh/provider-http (HttpDispatchTransport,
Zod-parsed responses, retry-by-default so a capture is never lost) and
@mbh/provider-indexeddb (IndexedDbQueueStorage via idb, durable across
reloads). Tested with fake fetch + fake-indexeddb.

Step 5d (the web layer — bootstrap step 5 complete):
- @mbh/client (pure): buildDeliverRequest (same domain PoD validation at
  capture time) + genRequestId (stable idempotency key). Tested.
- apps/web: Astro static output + one React island. Landing is pure Astro
  (zero JS); the driver app is the island at /app. PWA: hand-written
  service worker (network-first navigations, versioned mbh-shell-v1 cache,
  /api/* never cached), manifest.webmanifest, SVG icon, Barlow +
  Barlow Condensed fonts.
- The 30-second moment: MarkDelivered captures photos + signature (canvas
  pad) + recipient, buildDeliverRequest validates inline (red-star required
  fields), and onCommit enqueues via the real SyncQueue wired to the
  IndexedDB + HTTP providers at the composition root (apps/web/src/lib/
  queue.ts). Honest offline UX: a badge counts what's queued, rows show
  "Waiting for signal…", drains on mount / online event / 15s interval.
- Verified in a real browser (Playwright): filling the form and tapping
  Record delivery persists a deliverJob to IndexedDB (status queued) and
  shows the "saved to this device, sent automatically when you have signal"
  confirmation; the only network error is the expected /api/dispatch 404
  (no backend yet), which correctly keeps the item queued.
- Since there is no auth/backend yet, the active job is read from URL
  params purely for demo (?job=&carrier=); without them the app shows an
  honest "No active job" empty state. The token is null so drains retry —
  honest offline behaviour, not a bug.
- CI gains `pnpm check:web` (astro check — 0 errors) and `pnpm build`
  (astro build). Root eslint ignores apps/web/.astro generated files.

Step 6a (real DataStore provider — proven equivalent to the mock):
- @mbh/provider-firestore: FirestoreDataStore (Admin SDK; the only package
  importing firebase-admin). Transaction writes are buffered and flushed
  after the callback so all reads precede all writes (Firestore's rule)
  while the callback reads-then-writes naturally; the buffer is per-attempt
  so retry-on-contention re-runs cleanly. gRPC errors mapped to the
  contract's codes (ALREADY_EXISTS→already-exists, NOT_FOUND→not-found).
- pnpm test:contract runs the SAME DataStore contract suite against real
  Firestore on the emulator — all 13 pass, identical to the mock. This is
  the proof that mock-first CI is faithful to production. Wired into CI.

Step 6b (the HTTP dispatch boundary + the two functions):
- @mbh/actions gains handleHttpRequest — the exact logic the dispatch
  function runs, as a pure function of an HTTP-ish request (method, path,
  Authorization header, body). Routes /health (no auth) and POST
  /api/dispatch (authenticateActor from the bearer token → the action
  registry). Maps AppError codes to HTTP status (401/403/404/400/409/500)
  and returns the SAME { ok:true, result } | { ok:false, error } shape the
  HttpDispatchTransport already parses — the loop is closed at the logic
  level. Never leaks internal error detail. 9 tests against the mocks.
- functions/: exactly two gen2 functions (europe-west2). dispatch — a thin
  onRequest adapter over handleHttpRequest. drain — a 1-minute
  onSchedule claim/backoff/record SKELETON (no-op until the first outbound
  work type exists). composition.ts wires FirestoreDataStore +
  FirebaseAuthProvider (getAuth().verifyIdToken) + the registry, cached
  across warm invocations. Built + typechecked (in tsc -b); the boundary
  logic they wrap is fully unit-tested.

Full unit suite: 84 green; contract: 13 green (emulator); rules: 14 green;
astro check 0 errors; build, typecheck, lint, seed green.

Step 6c (go-live plumbing — all code/config done + emulator-proven):
- Project: mybackhaul-app (fresh). .firebaserc targets it; firebase.json at
  the repo root (firestore rules/indexes in firebase/, functions with an
  esbuild-bundle predeploy, hosting apps/web/dist with /api/** + /health
  rewrites to dispatch, emulators). Rules/contract scripts use the root
  config now.
- Functions deploy bundle: esbuild bundles src → dist/index.cjs (workspace
  deps + zod inlined; firebase-admin/functions external) so pnpm-workspace
  functions deploy cleanly; functions typechecked separately (noEmit, out of
  the composite graph).
- test:functions — the loop-closing integration test: builds functions, runs
  them in the emulator (functions+firestore+auth), mints a REAL Firebase
  token, POSTs to /api/dispatch through the real dispatch function, and
  asserts a real Firestore job is created (+ /health, 401 fail-closed,
  idempotent replay). 4 tests green. Wired into CI.
- Terraform (infrastructure/environments/production): budget alert
  (50/90/100%), uptime check on /health, keyless WIF pool/provider pinned to
  cpwaters/mbh-3, deploy service account + roles. terraform fmt + validate
  clean.
- CI deploy job: needs validate; main + push only; gated on the
  PRODUCTION_DEPLOY repo variable; keyless WIF auth; firebase deploy
  functions+hosting+firestore; then smoke:prod (scripts/smoke-prod.ts:
  /health 200, unauthenticated /api/dispatch 401 fail-closed, pages 200).

Full suite: 84 unit + 13 contract + 14 rules + 4 functions-integration green;
typecheck (root + functions), lint, build, seed green; terraform validate
clean.

## GO-LIVE COMPLETE — LIVE in production

The first production deploy is green. https://mybackhaul-app.web.app is
serving: landing 200, /app PWA 200, /health 200 via the hosting rewrite to
the gen2 `dispatch` function (europe-west2) → Firestore, unauthenticated
/api/dispatch 401 (fail-closed), firestore rules released, `drain` scheduled.
CI deploys keylessly via WIF on green; `smoke:prod` passes in the deploy job.

Infra provisioned via Terraform (WIF, deploy SA + least-priv roles incl.
firebaseextensions.editor, budget, uptime). The go-live surfaced several
cloud steps now captured in docs/runbooks/go-live.md: enable the full API set
up front (the least-priv deploy SA can't), set ADC quota project for the
budget apply, npm-clean functions manifest for the buildpack, region-pinned
hosting rewrites, and a one-time `allUsers` run.invoker grant on `dispatch`
(the last blocker — hosting 404s until the public function is invocable).

## Step 7 (external integrations — first outbound leg: load enrichment)

Built the architecture's way — labs → adapter-behind-interface → drain leg,
mock-first in CI, no third-party call anywhere in the request path.

Step 7a (geocoding + routing behind interfaces):
- domain: GeoPoint, RouteInfo, LoadRoute; Load gains optional `route` (integer
  metres/seconds). provider-interfaces: Geocoder + RouteProvider, each with a
  recoverable-flagged structured error.
- @mbh/wire: external wire schemas + the ONE mapper each (postcodes.io lookup,
  OSRM route); a well-formed not-found/no-route maps to null, only an
  unparseable body errors.
- provider-mocks: InMemoryGeocoder (scriptable) + InMemoryRouteProvider
  (deterministic haversine, scripted overrides), both with failOnce().
- provider-postcodes-io + provider-osrm: thin fetch adapters (transport + error
  classification; mapping lives in wire). Tested with a fake fetch.
- labs/: by-hand live-API drift-check scripts; a workspace package so tsc -b
  typechecks them, never run in CI.

Step 7b (the drain's first outbound leg):
- domain: OutboxTask (pending/claimed/done/failed, attempts, MAX 5). paths:
  outbox collection. postLoad now enqueues an enrichLoadRoute task atomically
  with the load.
- @mbh/actions runDrainOnce: reclaim stale claims → query pending → CAS-claim +
  read load → geocode both postcodes + route → record (load.route + task done +
  source:'system' audit) in ONE transaction. Unknown postcode / no route =
  permanent fail; recoverable provider error retries (attempt-capped, the
  1-minute schedule is the backoff). Pure — runs on mocks in CI, Firestore +
  real adapters in prod.
- functions/drain.ts wires runDrainOnce with FirestoreDataStore +
  PostcodesIoGeocoder + OsrmRouteProvider. Rules: outbox never client-readable/
  writable (+ deny tests). seed shows the enrichment end to end.

Full suite: 113 unit + 13 contract + 16 rules + 4 functions-integration green;
typecheck, lint, build, check:web, seed all green.

## Step 8 (E2E regression net + the footgun lint rule)

Step 8a (E2E browser journeys): @mbh/e2e — Playwright against the real
production bundle (astro preview serves it), selectors user-visible text only.
Four journeys: landing→app nav, the no-active-job empty state, the full
30-second moment (photo + drawn signature + recipient → "Delivery recorded" +
queued), and the required-proof guard. The core flow is offline-first so it
needs no backend — the E2E covers the browser DOM/React behaviour the
HTTP-level functions-integration test can't see. Wired into CI validate
(installs chromium, runs after build); `pnpm test:e2e` runs it locally.

Step 8b (footgun lint): react-hooks/rules-of-hooks is now an ERROR on
apps/web (a hook after a conditional early return blanks the screen yet
typechecks). A canary (tooling/lint-canary.test.ts) lints inline good/bad
snippets through the real eslint config and asserts the rule actually
fires — so a silent regression of the wiring fails the suite.

Full suite: 115 unit + 13 contract + 16 rules + 4 functions-integration +
4 E2E green; typecheck, lint, build, check:web, seed all green.

## Carrier listing projection (ADR-0002 — built)

Raw loads stay shipper-private; carriers browse a deliberately-narrow, safe
`listings/{loadId}` projection (route as town+postcode, goods summary, window,
headline price — never line1 or commercial internals).
- domain: Listing + listingFromLoad (the ONE projection mapper). paths:
  listings collection. postLoad writes the listing atomically with the load;
  acceptLoad deletes it (taken loads leave the browse); the drain mirrors the
  computed route onto the listing when it still exists.
- rules: any signed-in user may read listings, server-only writes (+ allow/deny
  tests). seed prints the live listing and its removal on accept.

Full suite: 119 unit + 13 contract + 19 rules + 4 functions-integration +
4 E2E green; typecheck, lint, build, check:web, seed all green.

## Sign-in (email/password + Google — built, mock-first)

The keystone slice: the app now authenticates, and every dispatch carries a
real ID token.
- provider-interfaces: AuthClient (signInWithPassword, signInWithGoogle,
  signOut, getIdToken, currentSession, subscribe) + AuthSession +
  AuthClientError. provider-mocks: MockAuthClient (scriptable, CI default).
- provider-firebase-auth-web: the ONLY firebase-auth-SDK importer, behind the
  interface (email/password + GoogleAuthProvider popup + onIdTokenChanged +
  connectAuthEmulator). A Firebase web app is registered; its PUBLIC config is
  baked into the bundle (apps/web/src/lib/auth.ts), projectId env-overridable.
- apps/web: useAuth hook, SignIn screen (email/password + Continue with
  Google), DriverApp gated on the session; useSyncQueue now gets the real
  getIdToken so drains are authenticated.
- E2E is now the FULL emulator stack (auth+firestore+functions+hosting):
  scripts/run-e2e.sh builds the emulator bundle (PUBLIC_USE_EMULATORS=true,
  PUBLIC_FIREBASE_PROJECT_ID=demo-mbh), seeds an auth user + in-transit job via
  admin, signs in through the UI, captures a PoD, and asserts the job reaches
  `delivered` in Firestore through the real dispatch function — then ALWAYS
  restores the prod bundle so a deploy can't ship the emulator flavour.

Full suite: 123 unit + 13 contract + 19 rules + 4 functions-integration +
4 full-loop E2E green; typecheck, lint, build (prod + emulator), check:web,
seed all green.

**FOUNDER STEP for production sign-in:** enable the sign-in providers in the
Firebase console (Authentication → Sign-in method): **Email/Password** and
**Google**. For Google, configure the OAuth consent screen and add
`mybackhaul-app.web.app` (+ `mybackhaul-app.firebaseapp.com`) as an authorized
domain. The code + E2E prove correctness against the emulator; providers are
just not enabled on the live project yet.

## Driver home — reads the active job from Firestore (built)

The driver app reads the signed-in driver's current job directly from Firestore
(rules-gated) instead of URL params.
- domain: Job now carries origin/destination (+ optional route), denormalized
  from the load by acceptLoad. provider-interfaces: JobReader; provider-mocks:
  MockJobReader. rules: a driver may read jobs where they are the driver — a
  direct field match placed FIRST so it also authorizes the driver-home list
  query `where driverActorId == uid`.
- provider-firestore-web: the ONLY Firestore web SDK importer, behind
  JobReader. apps/web: shared firebase-config, getJobReader, useActiveJob,
  DriverApp renders loading / no-active-job / capture from the read.
- E2E exercises the real read: seeds the job WITH delivery details + a jobless
  user; 5 journeys incl. the empty state, the job read from Firestore (shows
  Trafford → Leith, no URL params), the required-proof guard, and the full loop
  to `delivered`.

Full suite: 126 unit + 13 contract + 21 rules + 4 functions-integration +
5 full-loop E2E green; typecheck, lint, prod+emulator builds, check:web, seed.
CI actions bumped to Node-24 majors (checkout@v7, setup-node@v7, setup-java@v5,
pnpm/action-setup@v6, auth@v3).

## Carrier browse screen (built)

The marketplace's other side: a signed-in carrier browses available loads and
accepts one, which becomes their active job.
- provider-interfaces: ListingReader + MembershipReader; provider-mocks +
  a consolidated FirestoreReader (JobReader + ListingReader + MembershipReader,
  one emulator connection). rules: a user reads their OWN member docs across
  tenants (field-aligned collection-group query) so the app can resolve the
  carrier tenant id.
- app: useCarrierBrowse (resolves the carrier tenant + reads listings),
  AvailableLoads (each load with an Accept button), lib/dispatch (a one-shot
  ONLINE dispatch for accept — needs an immediate got-it/taken answer, distinct
  from the offline queue). DriverApp: no active job -> the browse; accept ->
  re-read the active job -> the delivery capture.
- E2E: a carrier signs in, browses (Avonmouth -> Cardiff read from Firestore),
  accepts, and the home switches to Mark delivered. 5 journeys green.

Full suite: 128 unit + 13 contract + 23 rules + 4 functions-integration +
5 full-loop E2E green; typecheck, lint, prod+emulator builds, check:web, seed.

Simplification to revisit: the browse uses the FIRST membership as the carrier
tenant (single-tenant assumption); multi-tenant selection + capability
filtering is a later refinement.

## Shipper post-a-load UI (built) — the whole loop is now UI-driven

- Memberships now carry tenant capabilities (FirestoreReader reads each
  tenant), so the app knows which tenant is a shipper vs carrier.
- app: useMemberships (derives shipperTenantId + carrierTenantId), useListings
  (carrier browse), PostLoad form (dispatches postLoad online). DriverApp is
  capability-aware: a shipper sees "Post a load"; a carrier sees their active
  delivery or the browse; a user with both sees both.
- E2E: a shipper signs in, fills the form, posts a load, sees "Load posted"
  (the load then appears in the carrier browse). 6 journeys green — the full
  marketplace loop is UI-driven: shipper posts -> carrier browses + accepts ->
  driver captures PoD offline -> delivered.

Full suite: 128 unit + 13 contract + 23 rules + 4 functions-integration +
6 full-loop E2E green; typecheck, lint, prod+emulator builds, check:web, seed.

## Server-side capability enforcement (built)

requireTenantCapability(tx, tenantId, capability) reads the tenant and refuses
the action if the capability is absent — enforced in the SAME transaction as
the role check. postLoad requires 'shipper'; acceptLoad requires 'carrier'. So
role alone (a carrier tenant's owner) can never post loads, and a shipper's
driver can never accept — the client's capability-aware UI is convenience, this
is the invariant. Tests cover both refusals + the still-allowed happy paths.

Full suite: 131 unit + 13 contract + 23 rules + 4 functions-integration +
6 full-loop E2E green.

## Multi-tenant UI selection (built)

A user who belongs to several tenants picks which to "act as"; the selected
tenant's capabilities drive the view.
- Membership now carries the tenant name (FirestoreReader reads it). useTenants
  resolves all memberships + a localStorage-persisted selection (falls back to
  the first tenant if the stored one isn't a membership). TenantSwitcher renders
  a picker only when there is more than one tenant.
- DriverApp: the selected tenant decides the sections — shipper -> Post a load;
  carrier -> active delivery or browse; a both-capability tenant shows both.
  Accept/post are scoped to the selected tenant id.
- E2E: a user in a shipper + a carrier tenant switches and the view changes
  (Post a load <-> the carrier browse). 7 journeys green.

Full suite: 131 unit + 13 contract + 23 rules + 4 functions-integration +
7 full-loop E2E green.

## User docs + screenshots (built)

Public /guide pages (pure Astro, zero JS, part of the deployed site, linked
from the landing) explaining sign-in + the shipper/carrier/driver flows and the
offline story. Screenshots are captured from the REAL app against the emulator
stack: `pnpm docs:screenshots` (scripts/capture-screenshots.sh + a Playwright
screenshots.config) writes PNGs into apps/web/public/guide/ (committed); the
guide embeds them. NOT part of CI (no binary churn) — regenerate when the UI
changes. An E2E journey asserts the guide page + link work.

The captures are desktop (1280x720, the guide's layout is built for that) in
UK English (`LANG=en_GB` for the browser, so date fields read dd/mm/yyyy).
The shipper capture answers postcodes.io and OSRM itself with fixed data, so
the route preview and distance fill in without those services. Map tiles are
still fetched from OpenStreetMap: on a network that blocks them the preview's
map is plain grey. The delivery confirmation is captured offline, as in a
yard. map.png is not used by the guide.

Full suite: 131 unit + 13 contract + 23 rules + 4 functions-integration +
8 full-loop E2E green; typecheck, lint, check:web, prod+emulator builds pass.

## Self-hosted OSRM (config + infra-as-code; founder runs the deploy)

The drain's OSRM endpoint is now configurable: functions/src/composition.ts
reads OSRM_BASE_URL (env), defaulting to the public demo server. CI writes
functions/.env from a GitHub `OSRM_BASE_URL` variable at deploy, so swapping to
a self-hosted OSRM is config, not code. infrastructure/osrm/ has a Dockerfile
(GB graph baked in), cloudbuild.yaml (heavy build on a 32-vCPU machine), and
Terraform for a scale-to-zero Cloud Run service (public + max_instances-bounded
for now; private-with-token is a documented follow-up). docs/runbooks/osrm.md
walks the founder through the build + deploy (heavy/costly, so founder-run).
Verified: composition change loads cleanly (test:functions 4/4), terraform
validate clean.

## Invoice email on delivery (config + infra-as-code; founder provisions SMTP)

Once deliverJob commits (PoD evidence + delivered status + event), it
atomically enqueues a `sendInvoiceEmail` outbox task (a second OutboxTaskType
alongside `enrichLoadRoute` — the same claim/retry/settle drain machinery,
extended, not duplicated). The drain builds the invoice from the job + both
tenants' own records — carrier/shipper company names from Tenant.name, the
recipient email from the shipper tenant owner's (falling back to a
dispatcher's) own UserProfile.email, the carrier's VAT number from their
owner's profile if set (best-effort — its absence never fails the invoice) —
and sends it via a new Mailer provider interface
(packages/providers/interfaces/src/mailer.ts), implemented by
`@mbh/provider-nodemailer` (nodemailer over SMTP + pdfkit for the PDF
attachment; CI runs on the in-memory mock, `InMemoryMailer`). A styled HTML
email + a matching one-page PDF, both rendered from the same InvoiceData (see
packages/domain/src/invoice.ts) so they can't drift apart. Records the send as
an append-only `job.invoiceSent` JobEvent + a system audit entry, same pattern
as `enrichLoadRoute`.

SMTP auth is read as a plain env var (functions/.env, written at deploy from
a GitHub Actions repository SECRET — encrypted, never committed, never in
chat), the same delivery mechanism as the non-secret SMTP_HOST/PORT/FROM,
just via the `secrets.` context instead of `vars.`. This is a deliberate
stopgap, not the intended end state — see the incident below for why.

**INCIDENT (self-inflicted, caught same-day, two rounds):**

*Round 1:* the first version of this change used firebase-functions'
`defineSecret()` + declared `secrets: [smtpUser, smtpPassword]` on the drain
function's config. Firebase resolves a function's declared secrets against
Secret Manager AT DEPLOY TIME — since neither the secrets nor the Secret
Manager API existed yet on the project, the deploy failed outright with
`Secret Manager API has not been used in project mybackhaul-app...`, and
because functions/hosting/firestore deploy as one command, NOTHING deployed
(hosting and firestore rules included) until fixed.

*Round 1's fix, and why it wasn't enough:* removed `secrets: [...]` from the
function config, expecting that to stop Firebase from checking Secret
Manager. It didn't — the deploy failed with the EXACT SAME error. Turns out
firebase-functions' parameterized-config system resolves EVERY `defineSecret()`
call found anywhere in the deployed bundle during deploy analysis,
independent of whether any specific function's `secrets: [...]` references
it — merely calling `defineSecret('SMTP_USER')` in a module that gets
bundled in is enough to trigger the Secret Manager lookup for the whole
deploy.

*Round 2's fix (current state):* stopped calling `defineSecret()` at all —
deleted functions/src/secrets.ts, and composition.ts now reads
`process.env.SMTP_USER`/`SMTP_PASSWORD` directly, exactly like
SMTP_HOST/PORT/FROM already do, sourced from a GitHub Actions repository
SECRET (`.github/workflows/ci.yml`) rather than Secret Manager. The intended
Secret-Manager-backed path is still real infrastructure
(infrastructure/environments/production/smtp.tf) — it's just not wired up
to the code right now, and applying or not applying it has no effect on
deploys either way (see the comment at the top of that file).

Founder action so far:
1. ~~Provision an SMTP mailbox for outbound invoices~~ — done: a mailbox on
   mybackhaul.app hosted via IONOS (Microsoft 365 reseller) —
   `smtp.ionos.co.uk`.
2. ~~Set the SMTP_USER/SMTP_PASSWORD repo SECRETS~~ — done
   (Settings → Secrets and variables → Actions → Secrets).
3. ~~Set the SMTP_HOST/SMTP_PORT/SMTP_FROM repo VARIABLES~~ — done
   (same page, Variables tab). Confirmed via the deploy job's own step name,
   which echoes the (non-secret) resolved value — `if [ -n
   "smtp.ionos.co.uk" ]; then`.
4. ~~Confirm a real send-test-invoice-email lands~~ — the founder toolbar's
   status readback (see below) surfaced a REAL, unrelated failure on the
   first live attempt: `invoice PDF rendering failed: Error: ENOENT: no such
   file or directory, open '/workspace/dist/data/Helvetica.afm'`. Root cause
   + fix in the incident round below — SMTP config itself was never the
   problem by this point.
5. Optional, later: migrate to real Secret Manager — enable the Secret
   Manager API, `terraform apply` smtp.tf, then reintroduce
   `defineSecret()`/`secrets: [...]` in a dedicated, deploy-tested change
   (not assumed to work from reading the docs, given the incidents below).

**INCIDENT round 3 (self-inflicted, caught via the founder toolbar's
send-test-invoice-email status readback — it polls its own outbox task and
shows the drain's real outcome, rather than a permanent "Queued"):**
pdfkit (used for the invoice PDF attachment) reads its standard font metrics
(Helvetica etc.) from disk at runtime, relative to its own `__dirname` —
`fs.readFileSync(__dirname + '/data/Helvetica.afm')`. esbuild bundles
pdfkit's CODE into `functions/dist/index.cjs`, but can't bundle a file read
at runtime, and `firebase.json`'s functions `ignore` list excludes
`node_modules` from the deploy entirely. So the deployed function had
pdfkit's logic but none of its font data — every invoice PDF render (real
or test) threw `ENOENT ... dist/data/Helvetica.afm` from the moment
`sendTestInvoiceEmail`/`sendInvoiceEmail` first exercised it, invisibly,
since nothing surfaced the failure until the toolbar's status readback
existed to show it. Passed every unit test because dev/CI always run
against the real `node_modules/pdfkit/js/data/*.afm` — never bundled,
never deployed, never missing there. Fixed by
`functions/scripts/copy-pdfkit-fonts.mjs` (wired into `functions/package.
json`'s `build` script): resolves pdfkit via `@mbh/provider-nodemailer`
(pnpm's strict, non-hoisted node_modules means pdfkit isn't reachable
directly from `functions/` — only from the package that actually declares
it as a dependency) and copies its `data/*.afm` directory to `functions/
dist/data/`, the exact path the bundled `__dirname` resolves to once
deployed. Verified by reproducing the exact failure AND the fix in an
isolated environment (a bare temp directory, cleared `NODE_PATH`, no repo
node_modules reachable) before shipping — not just inferred from reading
the code. New regression test: `functions/integration/pdfkit-fonts.
integration.test.ts` asserts every standard-font `.afm` file lands in
`dist/data` after a real build.

Before step 1-3, `SMTP_USER`/`SMTP_PASSWORD` were empty strings, so the
drain's `sendInvoiceEmail`/`sendTestInvoiceEmail` tasks failed cleanly (the
SMTP connection attempt fails inside sendInvoice's existing try/catch,
wrapped as a recoverable MailerError, retried a few times then permanently
failed — no different from any other Mailer failure) — everything else
(evidence, delivery status, the job event trail) was unaffected; billing is
additive, not load-bearing for the delivery flow, and — critically, after
this incident — it being unconfigured never blocked deploying anything else
either.

Verified: 194 unit tests green (drain claim/retry/failure paths, invoice
HTML/PDF rendering, NodemailerMailer with an injected fake transport — no
real SMTP call in CI, including a regression test for the incident above: a
throwing credential getter fails only sendInvoice, never the constructor),
`pnpm seed`'s walking skeleton now runs deliverJob -> a second drain pass ->
a captured invoice end-to-end against the in-memory mock. Could NOT run
`terraform fmt`/`validate` (no terraform binary in this sandbox) — the
founder should run both before applying.

## PoD photo upload + invoice attachments (done)

Attaches the PoD photo(s), the recipient's signature, and their name to the
invoice email. Landed in slices (small increments, each independently
green):

1. **Done** — domain + interfaces: `ObjectStorageUploader` (client, Blob),
   `ObjectStorageReader` (server, Buffer) — split rather than combined
   since client/server never interchange, mirroring the AuthClient/
   AuthProvider split. `BlobStore` for local (offline) blob holding.
   `Mailer.sendInvoice` gains an optional `MailAttachment[]` second
   parameter.
2. **Done** — real providers + rules: `@mbh/provider-firebase-storage-admin`
   (server download, `firebase-admin/storage`) and
   `@mbh/provider-firebase-storage-web` (client upload, `firebase/storage`).
   `firebase/storage.rules`: write-only, scoped to the job's assigned
   driver, max 10MB, must be an image — never client-readable, only the
   drain (admin SDK, bypasses rules) ever downloads. Uses the project's
   **default** Firebase-managed bucket.
3. **Done** — real photo capture: `MarkDelivered.tsx`'s `addPhotos()`
   persists the real `File` to a local IndexedDB blob store immediately
   (offline-safe), uploaded by the sync queue once online, right before the
   `deliverJob` dispatch (`SyncQueue`'s `resolvePayload` hook). The
   signature stays an inline base64 PNG data URL — a photo can be 1-5MB and
   would blow Firestore's 1MiB document cap stored the same way; a
   signature is a few KB and is fine as-is.
4. **Done** — the drain reads the job's PoD evidence and attaches the
   photo(s) + decoded signature to the invoice email, best-effort (a
   missing/unresolvable attachment never blocks the invoice itself
   sending).
5. **Done** — `backfillCloseJobs` action + a per-load "Mark as fulfilled"
   button on All Loads (see "Job closure + reuse-a-load" below) covers the
   equivalent of an on-demand resend for jobs stuck before `closeJob`
   existed. A dedicated `resendInvoiceEmail` action is still not built.

**Incident: Storage was never actually enabled in production, and every
delivery capture was silently stuck.** Slice 3 shipped a hard dependency —
`deliverJob` cannot dispatch until its photo finishes uploading to Storage
— without confirming the founder had done the one-time enablement this
section originally called out as a prerequisite. Cloud Storage for Firebase
was never turned on, so every upload attempt failed, and the sync queue's
`resolvePayload` throw put every delivery into permanent retry — visible to
the driver only as "Waiting to send," never completing, no invoice ever
enqueued. Fixed 2026-08-12: founder enabled Cloud Storage via the console,
`storage` added to CI's deploy `--only` list (`functions,hosting,firestore,
storage`) so `storage.rules` now deploys on every push to main, same as
everything else. **Lesson for next time a client-side action grows a new
hard dependency on a not-yet-verified-live backend service: prove it
against a real (or at least a deliberately staged) target before shipping
the client code that blocks on it — an emulator pass isn't enough.**

## Job closure + reuse-a-load (done)

While wiring up the invoice attachments, found that `Job.status` had a
`'closed'` value and `Load.status` had `'fulfilled'`, but nothing in the
codebase ever wrote either — a delivered job's load sat at `'matched'`
forever, indistinguishable from one still in flight, and could never be
marked complete or reused.

- `deliverJob` now atomically enqueues a second outbox task (`closeJob`)
  alongside `sendInvoiceEmail`. The drain's `processCloseJob` transitions
  `Job: delivered -> closed` and `Load: matched -> fulfilled`,
  independently of whether the invoice email itself succeeds.
- A `'fulfilled'` load shows a "Reuse this load" button on the shipper's
  All Loads page — opens Create Load pre-filled with that load's addresses
  (company name, street, town, postcode, contact name/email/phone), leaving
  weight, pallets, price, and the pickup/delivery schedule blank for a
  fresh entry. Pure client-side convenience, no new mutation path.
- `backfillCloseJobs` action (owner/dispatcher of the job's shipper or
  carrier tenant) repairs jobs that reached `'delivered'` before `closeJob`
  existed. `ShipperLoad` carries `needsClosureBackfill`, computed from an
  extra `loadsForShipper` query for the tenant's stuck jobs, so a "Mark as
  fulfilled" button appears directly on the affected load's card — scoped
  to just that one job (`backfillCloseJobs`'s optional `loadId`).

## Founder back office — CRM (built)

`/app/admin` (founder-gated in the UI, re-checked on every action):
Overview (live counts), Companies (+ a page per company), People, Loads,
Jobs, Activity (the audit log, newest first), Invitations, Tools.
- Reads: `AdminReader` (provider-interfaces) implemented by FirestoreReader;
  firestore.rules widen READS only with `|| isFounder()` on tenants, members
  (incl. the collection group), vehicles, addressBook, loads, jobs, events,
  evidence, userProfiles and audit. Rules tests cover each list read and
  that writes stay denied. Lists are unordered + bounded (ADMIN_LIST_LIMIT)
  and sorted in memory, so nothing needs a composite index.
- Controls (all through dispatch, founder-only, audited): suspendCompany
  (reason required; requireMember then refuses every member action; its
  available listings are withdrawn; acceptLoad/relistJob respect it),
  reinstateCompany (listings rebuilt), setMemberStatus, setMemberRole, and
  cancelLoad now lets the founder withdraw any company's available load.

## Subscriptions (built — dormant until the founder provisions Stripe)

See docs/adr/0004-subscriptions.md and docs/runbooks/billing.md.
- domain/billing.ts: tiers (lookup keys `mbh_<tier>_monthly`), allowances
  (Free 3 / Starter 25 / Growth 100 / Fleet unlimited loads a month),
  effectiveTier (founder override > entitled Stripe status > free).
- POST /api/billing/webhook → BillingWebhook (provider-stripe: HMAC verify +
  wire/stripe.ts Zod map) → `recordBillingEvent` as a SYSTEM action
  (ctx.source, set only by the boundary), idempotent on the Stripe event id;
  503 with no STRIPE_WEBHOOK_SECRET; smoke:prod checks a forged signature
  never gets a 2xx.
- postLoad enforces the allowance only while `platformConfig/billing.enforced`
  is on (founder switch in the back office).
- Shipper Billing page (/app/billing): plan, usage, payment links with
  client_reference_id, portal login link. Back office: Billing tab
  (switchboard + every shipper's plan) and Plan on each company page.
- `pnpm stripe:provision` (founder, own key) creates products/prices/links/
  portal/webhook via REST; idempotent.

## Tracking switches (built)

The founder can switch location tracking off for a whole company (shipper:
its loads are not followed; carrier: its drivers' phones report nothing) or
for one driver at one carrier — back office, company page and People.
- domain/tracking.ts: a job is tracked only while its shipper, carrier AND
  driver all allow it. `job.trackingAllowed` is decided in acceptLoad and
  re-decided for active jobs by `setCompanyTracking` / `setMemberTracking`
  in the same transaction; finished jobs keep how they were run.
- recordRoutePoint / recordMotion accept-and-drop on an untracked job
  (`recorded: false`, no event, no position in the audit) so a point already
  queued on the phone never surfaces as a failed upload.
- The driver app sends nothing on an untracked job and says so in place of
  the pause button; the shipper's trail says tracking is switched off.

## Free trial + Driver plan (built — dormant until enforcement is on)

ADR-0004 addendum. Every company gets 14 days (`trialEndsAt`, set in
createTenant; older companies: createdAt + 14d). `effectivePlan`: override >
entitled Stripe tier > trial > free. Driver tier (`mbh_driver_monthly`)
gates acceptLoad after the trial (`requireAcceptPlan`); shipper tiers gate
posting as before. Billing page is shared (/billing in both apps; drivers
reach it from Profile on mobile). Back office Billing lists every company,
and Plan offers only the tiers a company can use.

## New accounts untracked by default; timed free plans (built)

- createTenant sets `trackingDisabled: true`: a new company (shipper or
  carrier) is not tracked until the founder switches it on from its company
  page. Existing companies are unchanged.
- The founder's free plan (`setCompanyPlan`) takes `days` (7 / 14 / 30, or
  null for no end); `override.expiresAt` is checked by `activeOverride`, so
  an expired gift simply stops counting — no clean-up needed.

## 30-day trial; one post and one pick-up a day without a plan (built)

TRIAL_DAYS = 30 (`trialEndsAt` = later of stamp and createdAt + 30, so the
14-day stamps stretch). `POSTING_ALLOWANCE` / `PICKUP_ALLOWANCE` are
`{count, per: 'day' | 'month'} | null`; free is 1/day for both, shipper
plans are monthly posting, any plan makes pick-ups unlimited. Daily periods
start at UK midnight (`ukDayStart`). requireLoadAllowance / requireAcceptPlan
count loads / the carrier's jobs since the period start, in the action's
transaction. Billing shows a meter per limit; `jobsAcceptedSince` reads the
carrier's jobs (rules test pins the list).

**Now one a month.** Free is `{ count: 1, per: 'month' }` for both posting
and pick-ups, and so is posting on a Driver plan. A month starts on the 1st
(`monthStartUtc`). The Billing meter says "this month" and, once it is
used, "Resets on the 1st of the month". Daily periods are still supported
but no plan uses them.

## Driver New / Driver Fleet / Driver Pro (built)

The single Driver tier is split in three: `driver_new` (20 pick-ups/month),
`driver_fleet` (60/month) and `driver_pro` (unlimited). Legacy `driver` /
`mbh_driver_monthly` normalise to Driver New (`normalizeTier`). Pick-ups
count the carrier's jobs since the period start (day for free, month for
New and Fleet). Provisioning: DRIVER_NEW_PENCE / DRIVER_FLEET_PENCE /
DRIVER_PRO_PENCE; the portal offers switching between all tiers.

## Map tab: loads near you (built)

The driver app's Map tab (/map) is now "Loads near you": available loads whose
collection postcode is within a radius (10 / 25 / 50 / 100 miles, default 25,
remembered per phone in localStorage) of the device's GPS fix — a Leaflet map
with the radius drawn and a pin per load, and a nearest-first list that
accepts through dispatch. Distances are straight-line from the phone to the
pickup postcode, via the same useNearbyListings ranking as Available Loads
(lib/nearby.ts). An active job's route view moved to /map/route, reached from
the job card's "View Route".

Plotting: listings now carry `collectionPoint` (the collection postcode's
centre — no more precise than the postcode they already show), written by the
drain with the route and by `listingFromLoad` for an enriched load. The map
plots from it; only an unenriched listing is looked up on the phone, and a
failed lookup is retried rather than remembered. The founder's Tools →
"Place loads" (`placeListings`) places listings enriched before the field
existed and re-queues ones never enriched. The page searches around "My
location" or "A postcode" (remembered per phone), so it works without a fix.

## Stripe check and hand-made setups (built)

`pnpm stripe:check` (packages/providers/stripe/src/check.ts) is a read-only
audit of a Stripe account against what the backend needs: tagged monthly GBP
prices per plan, an active recurring link per plan, the webhook endpoint and
events, and the portal login page. It prints what to paste into Admin →
Billing. `pnpm stripe:provision` now adopts hand-made prices via
`ADOPT_PRICES=plan=price_…` (it tags them with the lookup key and
transfer_lookup_key), and reuses any active link already selling a plan's
price rather than creating a second one.

## ADR (dangerous goods) flag (built)

Create Load has an "ADR required" checkbox in Consignment Details. It is
stored as `consignment.adrRequired` (absent means not ADR, so older loads read
correctly), projected onto the listing and copied onto the Job at
acceptance. An orange "ADR" pill (`AdrPill` in JobCard.tsx) shows on the
shipper's Loads list, Available Loads, Loads near you, the driver's active
job and the back office's loads list.

It is enforced. A driver records their ADR certificate (number + expiry
date) on their own profile (`UserProfile.adrCertificate`). They add, renew
or remove it right on the Profile page (`AdrCertificateCard`, action
`setAdrCertificate`, which needs a saved profile first), or in Edit Profile
(updateProfile: an object sets it, null removes it, omitted keeps it).
An ADR load's "Add ADR certificate" button opens Profile with the form
already open.
acceptLoad refuses an ADR load (`forbidden`, not recoverable) unless the
accepting driver's certificate is in date on the UK calendar day
(`adrCertificateStatus` / `adrRefusal` in user-profile.ts). It is valid
through its expiry day. Available Loads and Loads near you say why up front
and disable Accept, with a button to the profile form. The back office's
People list shows each declared certificate. Like the licence number, it is
self-declared: nobody checks it against the issuing body's register.

## Feature switches (built)

Admin → Features lists platform-wide switches; each is off until the founder
turns it on. They are stored in `platformConfig/features` (readable by any
signed-in user, written only via the founder-only `setFeatureFlag` action,
one switch per call, audited). The domain is `features.ts`: `FeatureFlags`,
`DEFAULT_FEATURE_FLAGS`, `FEATURES` (what the page lists) and
`resolveFeatureFlags`, where a missing doc or unknown key reads as off. The
web reads the switches with `useFeatureFlags()`, which treats every feature
as off until they load, so nothing switched off flashes up.

The first switch is **Ratings**: off by default, so the star rating is gone
from the Profile page for drivers and shippers alike (both share
Profile.tsx). Switching it on brings back the stars on the profile card and
the Rating row. `UserProfile.rating` is untouched and still system-assigned.
To add a switch, add it to `FeatureFlags`, `DEFAULT_FEATURE_FLAGS` and
`FEATURES`, then gate the UI on `useFeatureFlags().flags.<key>`.

## Shipper/carrier banner and the Dual Operator (built; switched off)

A **Dual Operator** is the founder's name for a company signed up as both
shipper and carrier (`companyKind(...) === 'both'` in billing.ts).

A strip under the header (`RoleBanner`, under both nav bars) names the
company and its side: **Shipper** in the back office's indigo, **Carrier**
in the app's blue, and **Dual Operator** on an indigo-to-blue gradient.

Everything for the two-sided company sits behind the **Dual Operator
accounts** switch (Admin → Features, flag `dualOperator`), which is **off**.
While it is off, a two-sided company reads as a Carrier, is offered every
shipper and Driver plan, and is told about those plans when it hits a limit,
exactly as before. The server holds the same line: `setCompanyPlan` refuses
the combined plan, and the gates word refusals the old way. A company
already holding the combined plan keeps its entitlement either way.

With the switch on, a two-sided company has one plan only: **Dual Operator Unlimited**
(`dual_operator`, `mbh_dual_operator_monthly`, placeholder £319,
unlimited posting and pick-ups). `tiersFor(capabilities, dualOperatorOn)` is the single rule
for what is offered (Billing page, `setCompanyPlan`, the back office's
company Plan picker). Its payment link and price go in Admin → Billing like
the rest; until the founder re-runs `pnpm stripe:provision` (which adds just
the new price and link) and pastes the link, the plan shows as "Opening
soon". Stripe's portal lists every plan for switching and cannot be narrowed
per company (ADR-0004 addendum).

## Share this load (built)

"Share" on a load card (carrier: Available Loads, Loads near you; shipper:
All Loads, available loads only) calls `shareLoad`. That issues the load's
short link, `/l/<8-character code>`, in `shares/{code}` ({code, loadId,
createdAt, createdBy}). There is one code per load, so a second share returns
the same link (looked up by loadId alone, no index). Only a load still on
offer can be shared, by its shipper or by any carrier.

Share opens the phone's own share sheet (`navigator.share`) with the link
and `shareMessage`: that reaches Instagram, WhatsApp, Facebook, X and the
rest. Where there is no share sheet (most computers) the link is copied and
shown, trimmed to fit. A phone only opens the sheet straight after a tap, so
each load's link is kept for the visit once made; if the first try is
refused after the network wait, a "Share link" button opens it on the next
tap. (The earlier panel of per-network buttons was too wide on a phone and
has gone.)

The link opens `/l/` (pages/l.astro + `SharedLoadPage`), rewritten from
`/l/**` in firebase.json. It reads `shares/{code}` and then the listing,
without signing in: the rules now allow a **get** of one share or one
listing to anyone, while **listing** the board still needs an account. It
shows the listing only (towns and postcodes, dates, price, pallets, weight,
vehicle, ADR), never addresses or contacts, and says when the load has gone.
A visitor not signed in is taken as new: the haulier and shipper sign-up
pages come first, with "Sign in to accept" underneath. One already signed
in on that device gets "Open in MyBackHaul".

Link previews on Facebook and X show MyBackHaul's generic card (Base.astro
Open Graph tags, site set in astro.config): the page is static, and a
per-load preview would need server rendering, which the two-function budget
rules out. The load's details travel in the words posted with the link
(`shareMessage`).

## Vehicle requirements and the carrier filter (built)

Create Load's Vehicle Size and Vehicle Type ride onto the listing
(`vehicleSizes`, `vehicleTypes`; nothing else from postingDetails). They
show in load details everywhere, and carriers filter Available Loads and
Loads near you by size and type (`VehicleFilter`, `matchesVehicleFilter`).
A load must suit both, and a load that takes any size or any type always
passes that row. The choice is remembered on the device. The filters sit
folded inside one "Filters" dropdown (a count of what is on, Clear, and a
one-line summary while any is on); open, every button is one width, the
widest's, in a grid that keeps two columns on a 320px phone. Admin → Tools
→ "Place loads" also gives older listings their vehicle details.

## Plan prices: set in Stripe, read by the app (built)

The founder asked (December 2026) to scrap changing prices from the back
office: prices are set in Stripe only. The setPlanPrice action, the drain's
syncPlanPrice and the Stripe code that made prices and links have gone.
What is left:

- **Saving links.** The founder pastes each plan's payment link in Admin →
  Billing (`setBillingConfig`, which no longer takes prices). For every link
  that changed, it queues a `readPlanPrice` outbox task and marks
  `platformConfig/planPrices[tier] = { link, status: 'checking' }`. A changed
  or removed link drops the plan's old `monthlyPricePence`.
- **Reading the price.** The drain (`processReadPlanPrice`) calls the
  read-only `PlanCatalog.priceForPaymentLink`. `StripePlanCatalog` lists the
  account's payment links, a page at a time, finds the pasted address, and
  reads its line item's price. `InMemoryPlanCatalog` in mocks.
- **Judging it.** `linkedPriceProblem` in domain/billing.ts refuses a link that
  is switched off, one-off, not monthly, not GBP, untagged, or another plan's.
  It records the reason on the plan's check (`failed`). Otherwise one
  transaction writes the pence to `billingConfig.monthlyPricePence[tier]` and
  marks the check `done`, unless the link was swapped meanwhile.
- **Refresh.** `refreshPlanPrices` (founder) re-reads every link, for a price
  changed in Stripe behind an unchanged link.
- **Untagged prices.** A price made by hand in the Dashboard, with no plan
  tag, is accepted for the row its link was pasted into. Every price read
  as a plan's is remembered in `platformConfig/pricePlans` (priceId to plan,
  never removed). The webhook's subscription events carry `priceId`, and
  `recordBillingEvent` falls back to that register when the price has no
  tag, so subscribers keep their plan after the link moves on.
  `tierFromProductName` lets Fill links match an untagged price by its
  product's name.
- **Fill links from Stripe.** `importPlanLinks` (founder) queues an
  `importPlanLinks` task. The drain lists every switched-on live link
  (`PlanCatalog.planLinks`), and `choosePlanLinks` picks one per plan: usable
  by `linkedPriceProblem`, made for the plan first, then the newest. One
  transaction fills those plans' links, prices and checks. Progress, found
  and missing plans are in `platformConfig/linkImport`. The portal link is
  pasted by hand.
- **Retired tasks.** A `syncPlanPrice` task still queued is closed as failed,
  saying prices are changed in Stripe now.

The back office shows each price read-only, polls while any is
`checking`, and offers **Refresh prices from Stripe**. The webhook still
reads the plan with `tierFromPrice` (lookup key, then `metadata.mbh_tier`).
Needs `STRIPE_SECRET_KEY`, read-only is enough: Payment Links and Prices.
See docs/runbooks/billing.md §4a.

**Live mode only.** Test-mode links (`buy.stripe.com/test_…`,
`billing.stripe.com/p/login/test_…`) are refused by setBillingConfig and the
back office, and the scripts refuse `sk_test_`/`rk_test_` keys
(`isStripeTestModeUrl`, `isStripeLiveKey`).

## Load accepted email to the shipper (built)

When a carrier accepts a load, `acceptLoad` records who has it on the job
(`Job.carrierContact`, read by `readCarrierContact` in
packages/actions/src/carrier-contact.ts). It also queues a
`notifyLoadAccepted` outbox task in the same batch. The drain's
`processNotifyLoadAccepted` emails the shipper company's owner (else an
active dispatcher), the same address the invoice goes to. The email gives:
- the carrier's company;
- its contact name, phone and email, from the carrier owner's Company
  Contact (falling back to the owner's own name and email);
- the driver who accepted it;
- the load's route, dates and agreed price.

`Mailer.sendLoadAccepted` sends it through Nodemailer; the wording is in
`packages/domain/src/load-accepted.ts`. A shipper with no email fails the
task. SMTP errors retry up to `MAX_OUTBOX_ATTEMPTS`. A sent email writes a
system audit entry, `notifyLoadAccepted`, and stamps the job with
`carrierDetailsEmailedTo`/`At`. If the driver hands the load back before the
email goes, the job is gone and nothing is sent.

**On the shipper's load.** All Loads shows a Carrier section on an accepted
load: company, contact (phone and email are links), driver, and "These
details were emailed to …". `loadsForShipper` now reads all the shipper's
jobs (one per load), not only delivered ones. Jobs accepted before this have
no `carrierContact`, so they show no section.

**Confirm before accepting.** Accept Load (Available Loads and Loads near
you) opens a dialog, `ConfirmAcceptLoad`. It shows the route, collect-by
date and price, and says the shipper will be sent the carrier's details.
Nothing is dispatched until the carrier presses **Accept load**. Cancel,
Escape or a tap outside closes it.

## Profile: unique usernames, vehicle count, layout (built)

**Unique usernames.** No two people may hold the same username, ignoring
case and a leading "@". updateProfile keeps a claim per name at
`usernames/{key}` (`usernameDoc`, `usernameKey`), written in the same
transaction as the profile. A name someone else holds is refused ("The
username @x is taken. Choose another.", field `username`), and changing
yours frees the old one. A new name must be 3–30 letters, numbers, dots,
dashes or underscores (`validateUsername`). A name saved before this rule is
kept as it is, and claimed the next time its holder saves. Where two people
already shared a name, whoever saves first keeps it, and the other is asked
to choose another. Clients can't read or write `usernames` (rules test).

**Vehicle count.** The Profile's "Number of Vehicles" is the selected
company's active fleet: the same count as "My Vehicles" and the Fleet page.
The hand-typed `quantityOfVehicles` is off the Edit Profile form. The action
keeps the stored value when it is left out.

**Layout.** Company Address is a 2×2 grid (Street, Town / City, Postcode) on
both the profile and the form. On a wide screen the ADR card sits beside the
licence number, spanning the full width only while its form is open.

## DVLA vehicle checks, phase 1a (built; switched off)

ADR-0005 has the plan for all the government data checks. Built so far:

- `vehicle-check.ts` in the domain holds `DvlaVehicle`, `DvlaVehicleCheck`
  and `vehicleCheckIssues`. The warnings are worked out when shown, from
  what DVLA said, against now. `vehiclePassesDvlaCheck` gives the tick.
  Trailers are never checked (`vehicleNeedsDvlaCheck`).
- `VehicleRegistry` interface, `DvlaVesRegistry` in providers/dvla-ves,
  `parseVesLookup` in wire, and `InMemoryVehicleRegistry` in mocks. The
  parser accepts both DVLA field names where its spec and test data
  disagree.
- When the `vehicleChecks` switch is on, `addVehicle` queues a
  `checkVehicle` outbox task. The vehicle gets `dvlaQueuedAt` in the same
  write. `recheckVehicle` (fleet members, once an hour) and
  `checkAllVehicles` (founder, 100 per press) queue more.
- The drain's `processCheckVehicle` calls DVLA and writes `vehicle.dvla`,
  plus a system audit entry without the plate, in one transaction. Retired
  vehicles and trailers are skipped. No key means the check fails, saying so.
- `DvlaStatus` shows on vehicle cards in Fleet and Profile, with a Check
  again button. Admin → Tools has "Check all vehicles".
- Secret `DVLA_VES_API_KEY`. The optional variable `DVLA_VES_BASE_URL`
  points at DVLA's test service. See docs/runbooks/integrations.md.

Not yet built: scheduled re-checks (1b, which needs a range query or a
day-keyed schedule, see ADR-0005) and the shipper-facing badge (1c, since
jobs do not record a vehicle, so it will be a carrier-level fleet summary).
## Diesel index and minimum load price (built; switched off)

ADR-0006 explains the decisions.

- **Diesel index:**
  - `runFuelSync` (actions/fuel-sync.ts) runs at the end of every drain. It
    keeps `platformConfig/fuelIndex` from Fuel Finder: a full refresh daily
    (3 batches of 500 per run, about 12 runs) and changed prices every 15
    minutes.
  - It has a lease, and backs off 5 minutes after an error, or an hour if
    the credentials are refused.
  - Working copies are kept in `fuelSync/*` as one JSON string per
    document; no rule allows reading them.
  - Provider: `FuelPriceSource`, providers/fuel-finder (JSON-body
    client-credentials token, kept until a minute before expiry),
    `InMemoryFuelPriceSource`, and labs/fuel-finder.ts.
  - Live on 2026-11-30: 8,163 forecourts in 17 batches, UK median 188.7p.
- **Minimum** (`fuelMinimum` switch):
  - `loadPriceFloor` in domain/fuel.ts uses the loaded leg, one vehicle size
    (9, 25 or 35 L/100 km), and the median B7 diesel in the collection
    postcode area (the UK median under 5 forecourts), rounded up to the
    pound.
  - `postLoad` needs one size and the form's distance, refuses a lower
    price, and stores `fuelFloor`.
  - The drain's `fuelHoldFor` re-checks on its own route. More than 10%
    under means `fuelHold`: the listing is removed and the load can't be
    accepted.
- **Create Load:**
  - Vehicle size is a compulsory single choice.
  - Distance is read-only unless the route can't be found.
  - The minimum shows live, and a lower price is refused.
- **All Loads:** shows a held load with the minimum to repost at.
- **Secrets:** `FUEL_FINDER_CLIENT_ID` and `FUEL_FINDER_CLIENT_SECRET`
  (docs/runbooks/fuel-prices.md).

## Cancel subscription and renewal terms (built)

- Billing page: an owner's **Cancel subscription** (with confirmation) and
  **Keep my subscription**. The `changeSubscription` action records
  `billing.change` and queues a task. The drain step
  (actions/subscription-change.ts) sets `cancel_at_period_end` through
  `SubscriptionManager` (providers/stripe StripeSubscriptions), and the
  webhook keeps `change` shown until Stripe reports the state asked for.
  Allowed for a suspended company.
- Renewal terms: `renewalTerms(price)` is shown beside each plan link's pay
  button (`custom_text.submit`), set whenever the drain reads a link
  (`PlanCatalog.showRenewalTerms`). Each price on the Billing page says
  "Renews monthly until you cancel".
- Next: account deletion (decided: the company closes if its owner is its
  only member, otherwise ownership is handed over first; business records
  are kept with personal details removed; deletion is immediate after typing
  DELETE; a paid plan stops at once with no refund).

## Delete my account (built)

- Profile → **Delete my account** (type DELETE). The `deleteAccount` action
  refuses while a load is on the go or a company would be left with no owner.
  Otherwise it disables every membership at once and queues the erasure.
- The drain (`account-deletion-step.ts`) runs these steps, resuming at the
  one that failed:
  1. stop the plan of each company closing with them;
  2. delete the location trail;
  3. take their name and contacts out of jobs and loads ("Deleted user");
  4. close the companies, delete the profile and username;
  5. delete the login (`AccountDirectory`, Firebase Admin).
- Decisions and what is kept: docs/adr/0007-account-deletion.md.
- Not yet: the privacy notice should describe this; profile images and logos
  in Storage are not deleted.

## Next step

- Founder: run docs/runbooks/osrm.md to stand up OSRM, then set the
  OSRM_BASE_URL repo variable. Migrate the prototype's real accounts at cutover.
- SMTP secrets/variables are set and confirmed reaching the deployed
  function (IONOS-hosted mailbox); the pdfkit font-data deploy bug that was
  blocking every invoice PDF (round 3 above) is fixed. Migrating to real
  Secret Manager (infrastructure/environments/production/smtp.tf) is
  optional, later work, not blocking.
- A `resendInvoiceEmail` action + founder toolbar UI (reuses the
  send-test-invoice-email status-readback pattern) so a specific delivered
  job's invoice can be resent on demand, independent of `closeJob`'s
  backfill — not yet built.

## Known deferred items

- Firebase project, Terraform env, WIF deploy job: bootstrap step 6 —
  needs the founder to create the GCP/Firebase project + billing.
- Idempotency under real Firestore contention: the mock serializes
  transactions so a concurrent duplicate sees the marker directly; on
  Firestore, the create-marker-already-exists triggers a transaction retry
  that then hits the replay path. Same observable outcome, different
  mechanism — re-verify when the real provider lands (step 6).
- What3Words API plan is broken on the prototype (QuotaExceeded on
  convert-to-3wa) — resolve before the W3W provider is built here.
- OSRM: config + self-hosting infra are in place (OSRM_BASE_URL env +
  infrastructure/osrm/ + docs/runbooks/osrm.md). The drain still defaults to the
  public demo server until the founder runs the OSRM runbook and sets the
  OSRM_BASE_URL repo variable. postcodes.io is keyless and fine.
- Firestore indexes: the emulator does NOT enforce them, so a missing
  production index passes every test. The membership collection-group
  query (members.actorId) needs a COLLECTION_GROUP index — now in
  firebase/firestore.indexes.json. Any new collectionGroup/ordered query
  must add its index here or it fails ONLY in prod.
- The drain skips a task stuck 'claimed' by a crashed run for up to 5 minutes
  (STALE_CLAIM_MS) before reclaiming — acceptable; there is no time-range
  query in the DataStore contract to make it tighter without an index.
- Prototype (cpwaters/mbh-2) stays live as demo; account migration script
  happens at cutover.
