// The ONE source of document/collection paths. No literal Firestore-style
// path strings anywhere else in the codebase — a test pins this. Changing
// the storage layout means changing this file and nothing else.
//
// Collections:
//   tenants/{tenantId}
//   tenants/{tenantId}/members/{actorId}
//   tenants/{tenantId}/vehicles/{vehicleId}   (a carrier's fleet)
//   tenants/{tenantId}/addressBook/{entryId} (a shipper's saved addresses)
//   loads/{loadId}
//   jobs/{jobId}
//   jobs/{jobId}/events/{eventId}
//   audit/{auditId}
//   requests/{requestId}          (idempotency markers — never client-readable)
//   outbox/{taskId}               (outbound work for the drain — never client-readable)
//   listings/{loadId}             (carrier-facing projection of an available load)
//   userProfiles/{actorId}        (a user's own account profile — keyed by uid)
//   usernames/{key}               (who holds a username — never client-readable)

export const COLLECTIONS = {
  tenants: 'tenants',
  loads: 'loads',
  jobs: 'jobs',
  audit: 'audit',
  requests: 'requests',
  outbox: 'outbox',
  listings: 'listings',
  userProfiles: 'userProfiles',
  usernames: 'usernames',
} as const;

export function tenantsCollection(): string {
  return COLLECTIONS.tenants;
}

export function tenantDoc(tenantId: string): string {
  return `${COLLECTIONS.tenants}/${tenantId}`;
}

// The leaf name of the members subcollection — also the id for a
// collection-group query (a user reading their own member docs across tenants).
export const MEMBERS_SUBCOLLECTION = 'members';

export function membersCollection(tenantId: string): string {
  return `${tenantDoc(tenantId)}/${MEMBERS_SUBCOLLECTION}`;
}

export function memberDoc(tenantId: string, actorId: string): string {
  return `${membersCollection(tenantId)}/${actorId}`;
}

// A carrier's fleet lives under the owning tenant, so reads are gated by
// membership of that tenant (no field-alignment needed).
export const VEHICLES_SUBCOLLECTION = 'vehicles';

export function vehiclesCollection(tenantId: string): string {
  return `${tenantDoc(tenantId)}/${VEHICLES_SUBCOLLECTION}`;
}

export function vehicleDoc(tenantId: string, vehicleId: string): string {
  return `${vehiclesCollection(tenantId)}/${vehicleId}`;
}

// A shipper's saved addresses live under the owning tenant, so reads are
// gated by membership of that tenant (same shape as the fleet above).
export const ADDRESS_BOOK_SUBCOLLECTION = 'addressBook';

export function addressBookCollection(tenantId: string): string {
  return `${tenantDoc(tenantId)}/${ADDRESS_BOOK_SUBCOLLECTION}`;
}

export function addressBookEntryDoc(tenantId: string, entryId: string): string {
  return `${addressBookCollection(tenantId)}/${entryId}`;
}

export function loadsCollection(): string {
  return COLLECTIONS.loads;
}

export function loadDoc(loadId: string): string {
  return `${COLLECTIONS.loads}/${loadId}`;
}

export function jobsCollection(): string {
  return COLLECTIONS.jobs;
}

export function jobDoc(jobId: string): string {
  return `${COLLECTIONS.jobs}/${jobId}`;
}

export function jobEventsCollection(jobId: string): string {
  return `${jobDoc(jobId)}/events`;
}

export function jobEventDoc(jobId: string, eventId: string): string {
  return `${jobEventsCollection(jobId)}/${eventId}`;
}

export function jobEvidenceCollection(jobId: string): string {
  return `${jobDoc(jobId)}/evidence`;
}

export function jobEvidenceDoc(jobId: string, evidenceId: string): string {
  return `${jobEvidenceCollection(jobId)}/${evidenceId}`;
}

export function auditCollection(): string {
  return COLLECTIONS.audit;
}

export function auditDoc(auditId: string): string {
  return `${COLLECTIONS.audit}/${auditId}`;
}

export function requestMarkerDoc(requestId: string): string {
  return `${COLLECTIONS.requests}/${requestId}`;
}

export function outboxCollection(): string {
  return COLLECTIONS.outbox;
}

export function outboxTaskDoc(taskId: string): string {
  return `${COLLECTIONS.outbox}/${taskId}`;
}

export function listingsCollection(): string {
  return COLLECTIONS.listings;
}

// One listing per load — same id, so the projection is trivially found and
// removed when the load is taken.
export function listingDoc(loadId: string): string {
  return `${COLLECTIONS.listings}/${loadId}`;
}

// Short links to a load (/l/<code>), one per load. Anyone may read one by its
// code (the public share page); only dispatch writes them.
const SHARES_COLLECTION = 'shares';

export function sharesCollection(): string {
  return SHARES_COLLECTION;
}

export function shareDoc(code: string): string {
  return `${SHARES_COLLECTION}/${code}`;
}

export function userProfilesCollection(): string {
  return COLLECTIONS.userProfiles;
}

// One profile per user, keyed by their actorId (auth uid).
export function userProfileDoc(actorId: string): string {
  return `${COLLECTIONS.userProfiles}/${actorId}`;
}

// The claim on a username, by its key (usernameKey). Encoded so any name
// saved before usernames had a set shape still makes one document id.
export function usernameDoc(key: string): string {
  return `${COLLECTIONS.usernames}/${encodeURIComponent(key)}`;
}

// Invitations to the marketplace. Top-level: an invite exists before the
// company it creates, so it cannot live under a tenant. The doc id is the
// secret in the link.
const INVITES_COLLECTION = 'invites';

export function invitesCollection(): string {
  return INVITES_COLLECTION;
}

export function inviteDoc(inviteId: string): string {
  return `${INVITES_COLLECTION}/${inviteId}`;
}

// Platform-wide settings the founder controls from the back office. Readable
// by any signed-in user (nothing in them is secret), written only via
// dispatch.
const PLATFORM_CONFIG_COLLECTION = 'platformConfig';

export function billingConfigDoc(): string {
  return `${PLATFORM_CONFIG_COLLECTION}/billing`;
}

// What each plan's payment link sells, as last read from Stripe (checking,
// done, or failed with the reason). Written only by the billing actions and
// the drain.
export function planPricesDoc(): string {
  return `${PLATFORM_CONFIG_COLLECTION}/planPrices`;
}

// Every Stripe price the app has known as a plan's (priceId -> plan), for a
// subscription whose price carries no plan tag. Written only by the drain.
export function pricePlansDoc(): string {
  return `${PLATFORM_CONFIG_COLLECTION}/pricePlans`;
}

// Where the last "fill links from Stripe" stands. Written only by
// importPlanLinks and the drain.
export function linkImportDoc(): string {
  return `${PLATFORM_CONFIG_COLLECTION}/linkImport`;
}

// The median diesel prices the minimum load price is worked out from
// (FuelIndex). Written only by the drain; readable by any signed-in user.
export function fuelIndexDoc(): string {
  return `${PLATFORM_CONFIG_COLLECTION}/fuelIndex`;
}

// The drain's working copies of Fuel Finder data: each forecourt's postcode
// area and diesel price, and where the sync has got to. Server-only (no rule
// allows a client to read them): Fuel Finder's raw prices may not be
// redistributed.
export const FUEL_SYNC_COLLECTION = 'fuelSync';
export function fuelSyncDoc(name: 'state' | 'areas' | 'prices' | 'areasNext' | 'pricesNext'): string {
  return `${FUEL_SYNC_COLLECTION}/${name}`;
}

// The founder's feature switches (Admin → Features). Every profile page reads
// it to decide what to show.
export function featureFlagsDoc(): string {
  return `${PLATFORM_CONFIG_COLLECTION}/features`;
}

// One per Stripe customer: what the webhooks have told us about it, kept even
// before we know which company it belongs to, because Stripe does not promise
// to deliver checkout.session.completed before the subscription events.
// Server-internal — never client-readable.
const BILLING_CUSTOMERS_COLLECTION = 'billingCustomers';

export function billingCustomerDoc(customerId: string): string {
  return `${BILLING_CUSTOMERS_COLLECTION}/${customerId}`;
}
