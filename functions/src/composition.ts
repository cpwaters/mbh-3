import { getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import { randomUUID } from 'node:crypto';
import { FirestoreDataStore } from '@mbh/provider-firestore';
import { PostcodesIoGeocoder } from '@mbh/provider-postcodes-io';
import { OsrmRouteProvider } from '@mbh/provider-osrm';
import { NodemailerMailer } from '@mbh/provider-nodemailer';
import { FirebaseStorageReader } from '@mbh/provider-firebase-storage-admin';
import { StripeBillingWebhook, StripePlanCatalog, StripeSubscriptions, stripeFetch } from '@mbh/provider-stripe';
import { DvlaVesRegistry } from '@mbh/provider-dvla-ves';
import { FuelFinderSource } from '@mbh/provider-fuel-finder';
import { buildRegistry, type DrainDeps, type HttpDispatchDeps } from '@mbh/actions';
import { AccountDirectoryError, type AccountDirectory, type AuthProvider, type VerifiedActor } from '@mbh/provider-interfaces';

// The server composition root: the ONE place the concrete cloud providers are
// chosen and injected. Everything above depends on interfaces. Built lazily
// and cached across warm invocations.

class FirebaseAuthProvider implements AuthProvider {
  async verifyIdToken(idToken: string): Promise<VerifiedActor | null> {
    try {
      const decoded = await getAuth().verifyIdToken(idToken);
      return { actorId: decoded.uid, email: decoded.email ?? null };
    } catch {
      return null;
    }
  }
}

// Deletes the login of someone who deleted their account (drain only).
class FirebaseAccountDirectory implements AccountDirectory {
  async deleteLogin(actorId: string): Promise<void> {
    try {
      await getAuth().deleteUser(actorId);
    } catch (err) {
      if ((err as { code?: string }).code === 'auth/user-not-found') return; // already gone
      throw new AccountDirectoryError(err instanceof Error ? err.message : String(err), true);
    }
  }
}

function ensureApp(): void {
  if (getApps().length === 0) initializeApp();
}

const isoNow = (): string => new Date().toISOString();
const prefixedId = (prefix: string): string => `${prefix}-${randomUUID()}`;

let cached: HttpDispatchDeps | null = null;

// The Stripe webhook signing secret. Same stopgap path as SMTP_USER below:
// a GitHub Actions repository SECRET written to functions/.env at deploy —
// never committed, never in chat. Absent means the webhook route answers 503
// to everything (fail closed): no secret, no trust.
const stripeWebhookSecret = process.env.STRIPE_WEBHOOK_SECRET ?? '';

export function getDeps(): HttpDispatchDeps {
  if (cached !== null) return cached;
  ensureApp();
  cached = {
    store: new FirestoreDataStore(getFirestore()),
    auth: new FirebaseAuthProvider(),
    registry: buildRegistry(),
    now: isoNow,
    newId: prefixedId,
    billingWebhook: stripeWebhookSecret !== '' ? new StripeBillingWebhook(stripeWebhookSecret) : null,
  };
  return cached;
}

let cachedDrain: DrainDeps | null = null;

// The OSRM routing endpoint. Defaults to the public demo server (rate-limited,
// fine at pre-launch volume); set the OSRM_BASE_URL env var (functions/.env,
// applied at deploy) to a self-hosted OSRM before real volume — see
// infrastructure/osrm/ + docs/runbooks/osrm.md. No code change needed to swap.
// A plain env read (not a defineString param) so the emulator never prompts.
const osrmBaseUrl = process.env.OSRM_BASE_URL ?? 'https://router.project-osrm.org';

// SMTP connection details. Host/port/from are plain env vars (not secret),
// same as OSRM_BASE_URL. User/pass are genuinely secret — TEMPORARILY also a
// plain env var (functions/.env, written from a GitHub Actions repository
// SECRET at deploy — encrypted at rest, never committed, never in chat) —
// NOT firebase-functions' defineSecret()/Secret Manager. That's deliberate:
// this project tried Secret Manager first, but ANY defineSecret() call
// anywhere in the bundle makes `firebase deploy` resolve it against Secret
// Manager during analysis, for every function, regardless of whether a
// function's own `secrets: [...]` references it — so a not-yet-provisioned
// secret broke the ENTIRE deploy (functions+hosting+firestore are one
// command), twice, before this was found. See docs/HANDOFF.md's "Invoice
// email on delivery" section for the incident and the real Secret-Manager
// migration this env-var path is a stopgap for (infrastructure/environments/
// production/smtp.tf already has that path ready, just not wired up yet).
const smtpHost = process.env.SMTP_HOST ?? '';
const smtpPort = Number(process.env.SMTP_PORT ?? '587');
const smtpFrom = process.env.SMTP_FROM ?? 'invoices@mybackhaul.app';
const smtpUserEnv = process.env.SMTP_USER ?? '';
const smtpPasswordEnv = process.env.SMTP_PASSWORD ?? '';

// The Stripe secret key, for reading what each plan's payment link sells (the
// drain's readPlanPrice; prices are set in Stripe, never from the app). Same
// stopgap path as the webhook secret: a GitHub Actions repository SECRET
// written to functions/.env at deploy. A restricted key with READ access to
// Payment Links and Prices is all it needs. Absent means a price read fails
// with that reason; nothing else needs it.
const stripeSecretKey = process.env.STRIPE_SECRET_KEY ?? '';

// DVLA's Vehicle Enquiry Service key, for checking carriers' vehicles (the
// drain's checkVehicle). Same stopgap path as the Stripe keys: a GitHub
// Actions repository SECRET written to functions/.env at deploy. Absent means
// a check fails with that reason. DVLA_VES_BASE_URL (a repo VARIABLE, not
// secret) points at DVLA's test service instead of the live one.
const dvlaVesApiKey = process.env.DVLA_VES_API_KEY ?? '';
const dvlaVesBaseUrl = process.env.DVLA_VES_BASE_URL ?? '';
// Fuel Finder (UK Government) client id and secret, for the diesel price
// index behind the minimum load price. Same stopgap path as the Stripe keys:
// GitHub Actions repository SECRETS written to functions/.env at deploy.
// Absent means no index is kept, and no minimum price can be worked out.
const fuelFinderClientId = process.env.FUEL_FINDER_CLIENT_ID ?? '';
const fuelFinderClientSecret = process.env.FUEL_FINDER_CLIENT_SECRET ?? '';

// The drain's providers: the real HTTP adapters. postcodes.io is keyless.
export function getDrainDeps(): DrainDeps {
  if (cachedDrain !== null) return cachedDrain;
  ensureApp();
  cachedDrain = {
    store: new FirestoreDataStore(getFirestore()),
    geocoder: new PostcodesIoGeocoder(),
    routeProvider: new OsrmRouteProvider({ baseUrl: osrmBaseUrl }),
    mailer: new NodemailerMailer({
      from: smtpFrom,
      host: smtpHost,
      port: smtpPort,
      user: () => smtpUserEnv,
      pass: () => smtpPasswordEnv,
    }),
    objectStorage: new FirebaseStorageReader(),
    planCatalog: stripeSecretKey !== '' ? new StripePlanCatalog(stripeFetch(stripeSecretKey)) : null,
    subscriptions: stripeSecretKey !== '' ? new StripeSubscriptions(stripeFetch(stripeSecretKey)) : null,
    accounts: new FirebaseAccountDirectory(),
    vehicleRegistry:
      dvlaVesApiKey !== ''
        ? new DvlaVesRegistry({ apiKey: dvlaVesApiKey, ...(dvlaVesBaseUrl !== '' ? { baseUrl: dvlaVesBaseUrl } : {}) })
        : null,
    // One instance per warm function, so its access token is reused across runs.
    fuelPrices:
      fuelFinderClientId !== '' && fuelFinderClientSecret !== ''
        ? new FuelFinderSource({ clientId: fuelFinderClientId, clientSecret: fuelFinderClientSecret })
        : null,
    now: isoNow,
    newId: prefixedId,
  };
  return cachedDrain;
}
