import type { DvlaVehicleCheck } from './vehicle-check.js';
// Domain entities. Zero dependencies — no vendor SDKs, no framework code,
// no browser APIs. Timestamps are ISO-8601 UTC strings; money is integer
// GBP pence. Every tenant-scoped document carries a denormalized tenantId.

import type { LoadRoute } from './geo.js';
import type { LoadFuelFloor, LoadFuelHold } from './fuel.js';
import type { TenantBilling } from './billing.js';
import type { AdrCertificate } from './user-profile.js';

export type TenantCapability = 'shipper' | 'carrier';

// A suspended company keeps its records and can still read them, but none of
// its members can act and its available loads are withdrawn from the browse
// until the founder reinstates it. Absent means active — every company
// created before suspension existed is active.
// closed: its only member deleted their account (account-deletion.ts).
export type TenantStatus = 'active' | 'suspended' | 'closed';

export interface Tenant {
  tenantId: string;
  name: string;
  capabilities: TenantCapability[];
  createdAt: string;
  // The company's own logo, letterheading its invoices. Absent until someone
  // sets one, in which case invoices carry the MyBackHaul mark instead.
  logoRef?: string;
  logoContentType?: string;
  status?: TenantStatus;
  // Why, as the founder wrote it — shown back to the company's members so a
  // refused action explains itself. Kept after reinstatement as history.
  suspendedReason?: string;
  suspendedAt?: string;
  closedAt?: string; // set when status becomes 'closed'
  // Set by the founder to switch location tracking off for this company:
  // as a shipper, its loads are not followed; as a carrier, its drivers'
  // phones report nothing. Absent means on. See tracking.ts.
  trackingDisabled?: boolean;
  // When the company's free trial ends — set when it is created. Older
  // companies have none, and are treated as 30 days from createdAt.
  trialEndsAt?: string;
  // The company's plan — see billing.ts. Absent until it first subscribes or
  // the founder gives it one; absent means the free allowance.
  billing?: TenantBilling;
}

export type Role = 'owner' | 'dispatcher' | 'driver';
export type MemberStatus = 'active' | 'disabled';

// Members are disabled, never deleted — audit attribution must survive.
export interface Member {
  tenantId: string;
  actorId: string;
  displayName: string;
  role: Role;
  status: MemberStatus;
  createdAt: string;
  // Set by the founder to switch location tracking off for this one person
  // at this one company. Absent means on.
  trackingDisabled?: boolean;
  // Set when the person deleted their account: the name above then reads
  // "Deleted user". The membership stays, disabled, for the history.
  deletedAt?: string;
}

export interface Address {
  line1: string;
  town: string;
  postcode: string;
}

export interface ConsignmentDetails {
  description: string;
  weightKg: number;
  palletCount: number;
  // Dangerous goods: the load must travel under ADR, so only a driver with an
  // ADR certificate (and a vehicle equipped for it) can take it. Absent on
  // loads posted before the field existed, which means not ADR.
  adrRequired?: boolean;
}

// A Load is the shipper's listing. It is matched at most once; the
// operational life of the work after acceptance lives on the Job.
export type LoadStatus = 'available' | 'matched' | 'cancelled' | 'fulfilled';

// Extra distributor-supplied metadata from the create-load form, kept so the
// shipper's loads round-trip faithfully. Optional — the marketplace core is
// origin/destination/consignment/price/dates on the Load itself.
export interface LoadPostingDetails {
  sourceCompanyName: string;
  destinationCompanyName: string;
  sourceContact: ProfileContact;
  destinationContact: ProfileContact;
  pickupTime: string;
  deliveryTime: string;
  distanceMiles: number;
  volumeM3: number;
  specialInstructions: string;
  vehicleSizes: string[]; // van / rigid / artic
  vehicleTypes: string[]; // refrigerated / box / flat_bed / ...
  paymentType: ProfilePaymentType;
}

export interface Load {
  loadId: string;
  tenantId: string; // the shipper tenant that owns the listing
  status: LoadStatus;
  origin: Address;
  destination: Address;
  consignment: ConsignmentDetails;
  priceGbpPence: number;
  pickupBy: string;
  deliverBy: string;
  createdAt: string;
  // Distributor create-load metadata (optional).
  postingDetails?: LoadPostingDetails;
  // The minimum price it was posted against, while the minimum is switched on
  // (fuel.ts). Absent on loads posted before.
  fuelFloor?: LoadFuelFloor;
  // Set by the drain when the server's own route shows the price is clearly
  // below the diesel cost: the load is off the board until reposted.
  fuelHold?: LoadFuelHold;
  // System-written enrichment (geocode + driving route), absent until the
  // drain has processed this load. Never user-supplied.
  route?: LoadRoute;
}

// A Job is the cross-tenant record created by acceptance — the shared,
// append-only object both parties can read, where evidence and status live.
export type JobStatus = 'accepted' | 'collected' | 'in_transit' | 'delivered' | 'closed';

// Who has a load and how to reach them: the carrier company, its contact
// (from the carrier owner's Company Contact, else the owner's own name and
// email) and the driver who accepted it. Taken at acceptance.
export interface JobCarrierContact {
  companyName: string;
  contactName?: string;
  phone?: string;
  email?: string;
  driverName?: string;
}

export interface Job {
  jobId: string;
  loadId: string;
  shipperTenantId: string;
  carrierTenantId: string;
  driverActorId: string;
  status: JobStatus;
  createdAt: string;
  // Delivery details denormalized from the load at acceptance — the carrier is
  // entitled to them now (they must collect and deliver), and they let the
  // driver's home render without reading the shipper-private load. `route` is
  // present only if the drain had enriched the load by acceptance time.
  origin: Address;
  destination: Address;
  // Collection/delivery company names, denormalized from the load's posting
  // details at acceptance so the driver sees who they're collecting from and
  // delivering to — without reading the shipper-private load. Absent if the
  // load carried no posting details.
  originCompanyName?: string;
  destinationCompanyName?: string;
  // Dangerous goods, carried over from the load at acceptance, so the driver
  // sees it on their job without reading the shipper-private load.
  adrRequired?: boolean;
  // The carrier's pay for the job, denormalized from the load at acceptance so
  // it is fixed at the price agreed and the driver's earnings read never needs
  // the shipper-private load.
  priceGbpPence: number;
  route?: LoadRoute;
  // Whether the driver's phone may report position on this job. Decided at
  // acceptance from the shipper's, the carrier's and the driver's switches,
  // and re-decided whenever the founder flips one of them while the job is
  // active. Absent (older jobs) means allowed.
  trackingAllowed?: boolean;
  // Shown to the shipper on the load and emailed to it (notifyLoadAccepted).
  // Absent on jobs accepted before it was recorded.
  carrierContact?: JobCarrierContact;
  // Set by the drain once that email has gone: where, and when.
  carrierDetailsEmailedTo?: string;
  carrierDetailsEmailedAt?: string;
  // Set when the job transitions to `delivered` — the timestamp earnings are
  // bucketed by. Absent until then.
  deliveredAt?: string;
}

// A user's own account profile — cross-tenant identity they control, keyed by
// actorId (the auth uid). Mirrors the mbh-2 prototype's rich driver profile.
export interface ProfileAddress {
  street: string;
  town: string;
  city: string;
  postcode: string;
}

export interface ProfileContact {
  name: string;
  email: string;
  phone: string;
}

export interface ProfilePaymentType {
  invoiced: boolean;
  instantPayment: boolean;
}

export interface UserProfile {
  actorId: string;
  username: string;
  firstName: string;
  lastName: string;
  email: string;
  dateOfBirth: string;
  companyName: string;
  companyRegistrationNumber: string;
  companyAddress: ProfileAddress;
  companyContact: ProfileContact;
  vatNumber: string;
  drivingLicenseNumber: string;
  // Needed to accept a load marked ADR (see user-profile.ts). Absent: none held.
  adrCertificate?: AdrCertificate;
  quantityOfVehicles: number;
  paymentType: ProfilePaymentType;
  rating: number; // system-assigned; never user-editable
  image: string; // profile image URL
  displayName: string; // `${firstName} ${lastName}`, kept for the nav + onboarding
  updatedAt: string;
  // Set when they ask to delete their account; the drain then erases this
  // profile within a minute or two.
  deletionRequestedAt?: string;
}

// A Vehicle is a carrier's fleet asset, held under the owning carrier tenant.
// Retired, never deleted — fleet history must survive. Fields mirror mbh-2.
export type VehicleType = 'van' | 'unit' | 'trailer' | 'rigid';
export type VehicleConfiguration =
  | 'refrigerated'
  | 'flatbed'
  | 'tanker'
  | 'curtain sider'
  | 'box'
  | 'skeleton';
export type VehicleStatus = 'active' | 'retired';

// Which of these a given type actually carries is vehicle.ts's rule
// (vehicleNeedsRegistrationDetails / vehicleNeedsConfiguration): a trailer has
// no plate, make, model or year of its own, and a unit (tractor) has no
// configuration — so those fields are empty (or 0) on such a record rather
// than absent, and readers must render around that.
export interface Vehicle {
  vehicleId: string;
  tenantId: string; // the carrier tenant that owns the vehicle
  registration: string; // UK number plate, normalized (uppercase, single-spaced); '' on a trailer
  make: string; // '' on a trailer
  model: string; // '' on a trailer
  year: number; // 0 on a trailer
  // The fleet number painted on a trailer's side — how a yard actually refers
  // to one. It is a trailer's ONLY identifier (it carries no plate of its
  // own), so it is required there and '' on everything else.
  trailerNumber: string;
  vin: string; // may be empty
  vehicleType: VehicleType;
  vehicleConfiguration: VehicleConfiguration | ''; // '' on a unit
  status: VehicleStatus;
  createdAt: string;
  createdBy: string; // the actorId that added it
  // The latest check against DVLA's register, written only by the drain
  // (checkVehicle). Absent until the first check comes back.
  dvla?: DvlaVehicleCheck;
  // When a check was last asked for, so a second request within the hour
  // (or while one is waiting) is not sent to DVLA again.
  dvlaQueuedAt?: string;
}

// A shipper's saved collection/delivery point, offered in the create-load
// form. Archived, never deleted (see address-book.ts). Held under the owning
// shipper tenant, so it is shared by that company's members rather than
// private to whoever first typed it.
export type AddressBookEntryStatus = 'active' | 'archived';

// The user-supplied half of an entry — what a create/update action accepts,
// and what validateAddressBookEntry() checks.
export interface AddressBookEntryInput {
  label: string; // what the shipper picks from the dropdown, e.g. "Tesco Trafford DC"
  companyName: string;
  line1: string;
  town: string;
  postcode: string;
  contactName: string;
  contactEmail: string;
  contactPhone: string;
}

export interface AddressBookEntry extends AddressBookEntryInput {
  entryId: string;
  tenantId: string; // the shipper tenant that owns it
  status: AddressBookEntryStatus;
  createdAt: string;
  createdBy: string; // the actorId that saved it
  updatedAt: string;
}

export type EventSource = 'member' | 'system';

// JobEvents are append-only. Corrections are new events that name what they
// correct — never edits of prior events.
export interface JobEvent {
  eventId: string;
  jobId: string;
  type: string;
  at: string;
  actorId: string;
  source: EventSource;
  detail?: Record<string, unknown>;
}
