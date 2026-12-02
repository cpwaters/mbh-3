import { useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { AlertTriangle, Package, Weight, Box, Clock, Navigation, XCircle, Copy, Wrench, Truck, Phone, Mail, User, MailCheck } from 'lucide-react';
import { formatGbp, type LoadStatus } from '@mbh/domain';
import { genRequestId } from '@mbh/client';
import type { ShipperLoad } from '@mbh/provider-interfaces';
import { useApp } from '../context';
import { useJobTrail } from '../../components/useJobTrail';
import { TrailStatus } from './LoadTrail';
import { useShipperLoads } from '../../components/useShipperLoads';
import { dispatchAction } from '../../lib/dispatch';
import LiveLocationMap from '../LiveLocationMap';
import { extractPostcode, geocodePostcode, type GeoPoint } from '../../lib/geocode';
import { getDrivingRoute } from '../../lib/routing';
import { ShareLoad } from '../../components/ShareLoad';
import type { Form } from './CreateLoad';
import {
  JobCard,
  JobCardRoute,
  JobCardPayment,
  JobCardSection,
  JobCardActions,
  JobCardStatusBadge,
  LoadVehicleDetails,
} from '../JobCard';
import { PAGE } from '../../components/page-width';

const TRACKABLE_STATUSES = ['matched', 'accepted', 'collected', 'in_transit'];

// Who has the load and how to reach them, once a carrier has accepted it.
function CarrierDetails({ load }: { load: ShipperLoad }) {
  const carrier = load.carrier;
  if (carrier === null) return null;
  return (
    <JobCardSection>
      <section aria-label="Carrier" className="rounded-lg border border-blue-200 bg-blue-50 p-3 text-sm">
        <div className="flex items-center gap-2 font-semibold text-gray-900">
          <Truck className="w-4 h-4 text-blue-600 shrink-0" />
          <span>Carrier: {carrier.companyName}</span>
        </div>
        <dl className="mt-2 grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1 text-gray-700">
          {carrier.contactName && (
            <div className="flex items-center gap-2 min-w-0">
              <dt className="sr-only">Contact</dt>
              <User className="w-3.5 h-3.5 text-gray-500 shrink-0" />
              <dd className="truncate">{carrier.contactName}</dd>
            </div>
          )}
          {carrier.phone && (
            <div className="flex items-center gap-2 min-w-0">
              <dt className="sr-only">Phone</dt>
              <Phone className="w-3.5 h-3.5 text-gray-500 shrink-0" />
              <dd>
                <a className="text-blue-700 hover:underline" href={`tel:${carrier.phone.replace(/\s+/g, '')}`}>
                  {carrier.phone}
                </a>
              </dd>
            </div>
          )}
          {carrier.email && (
            <div className="flex items-center gap-2 min-w-0">
              <dt className="sr-only">Email</dt>
              <Mail className="w-3.5 h-3.5 text-gray-500 shrink-0" />
              <dd className="truncate">
                <a className="text-blue-700 hover:underline" href={`mailto:${carrier.email}`}>
                  {carrier.email}
                </a>
              </dd>
            </div>
          )}
          {carrier.driverName && (
            <div className="flex items-center gap-2 min-w-0">
              <dt className="sr-only">Driver</dt>
              <Truck className="w-3.5 h-3.5 text-gray-500 shrink-0" />
              <dd className="truncate">Driver: {carrier.driverName}</dd>
            </div>
          )}
        </dl>
        {load.carrierEmailedTo !== null && (
          <p className="mt-2 flex items-center gap-1.5 text-xs text-gray-600">
            <MailCheck className="w-3.5 h-3.5 shrink-0" />
            <span className="min-w-0 break-words">These details were emailed to {load.carrierEmailedTo}</span>
          </p>
        )}
      </section>
    </JobCardSection>
  );
}

// The addresses of a fulfilled load, carried into a fresh Create Load form —
// weight, pallets, price, and schedule are deliberately left for the shipper
// to fill in fresh (see CreateLoad.tsx's "reused" prefill).
function reuseFieldsFrom(load: ShipperLoad): Partial<Form> {
  return {
    source_company_name: load.sourceCompanyName,
    source_street: load.originAddress.line1,
    source_town: load.originAddress.town,
    // No separate "city" is stored on the domain Address — town is the
    // closest available value, and it's editable if the shipper wants to
    // be more precise.
    source_city: load.originAddress.town,
    source_postcode: load.originAddress.postcode,
    source_contact_name: load.sourceContact.name,
    source_contact_email: load.sourceContact.email,
    source_contact_phone: load.sourceContact.phone,
    destination_company_name: load.destinationCompanyName,
    destination_street: load.destinationAddress.line1,
    destination_town: load.destinationAddress.town,
    destination_city: load.destinationAddress.town,
    destination_postcode: load.destinationAddress.postcode,
    destination_contact_name: load.destinationContact.name,
    destination_contact_email: load.destinationContact.email,
    destination_contact_phone: load.destinationContact.phone,
  };
}

// A small map for one load: geocodes its origin/destination strings, draws the
// road-following route, and — once a carrier has it — overlays where the load
// has actually been, from the driver's recorded breadcrumbs. The planned route
// and the travelled trail are drawn differently on purpose; a shipper chasing
// a late load needs to tell the plan from what happened.
function LoadRouteMap({
  origin,
  destination,
  loadId,
  shipperTenantId,
}: {
  origin: string;
  destination: string;
  loadId: string;
  shipperTenantId: string | null;
}) {
  const [originPin, setOriginPin] = useState<GeoPoint | null>(null);
  const [destinationPin, setDestinationPin] = useState<GeoPoint | null>(null);
  const [routeGeometry, setRouteGeometry] = useState<GeoPoint[] | null>(null);

  useEffect(() => {
    let cancelled = false;
    Promise.all([geocodePostcode(extractPostcode(origin)), geocodePostcode(extractPostcode(destination))]).then(
      ([o, d]) => {
        if (cancelled) return;
        setOriginPin(o);
        setDestinationPin(d);
      }
    );
    return () => {
      cancelled = true;
    };
  }, [origin, destination]);

  useEffect(() => {
    if (!originPin || !destinationPin) {
      setRouteGeometry(null);
      return;
    }
    let cancelled = false;
    getDrivingRoute(originPin, destinationPin).then((r) => {
      if (!cancelled) setRouteGeometry(r);
    });
    return () => {
      cancelled = true;
    };
  }, [originPin, destinationPin]);

  // The panel is only rendered while it is open, so the read is scoped to
  // exactly the load the shipper is looking at.
  const { trail, loading: trailLoading, error: trailError, reload: reloadTrail } = useJobTrail(
    loadId,
    shipperTenantId,
    true
  );
  // Fixed at render rather than ticking: the ages shown are in minutes, and a
  // per-second clock would re-render every open map for no visible gain.
  const now = Date.now();

  const trailPins = trail?.points.map((p) => ({ lat: p.lat, lng: p.lng })) ?? [];
  const latest = trailPins[trailPins.length - 1];

  return (
    <div className="space-y-2">
      <div className="h-72 rounded-lg overflow-hidden border border-gray-200">
        {originPin || destinationPin ? (
          <LiveLocationMap
            origin={originPin ? { ...originPin, label: origin } : undefined}
            destination={destinationPin ? { ...destinationPin, label: destination } : undefined}
            routeGeometry={routeGeometry ?? undefined}
            trail={trailPins.length > 1 ? trailPins : undefined}
            currentLocation={latest !== undefined ? { ...latest, label: 'Last recorded position' } : undefined}
          />
        ) : (
          <div className="h-full flex items-center justify-center bg-gray-50 text-gray-500 text-sm">
            Loading route...
          </div>
        )}
      </div>
      <TrailStatus
        trail={trail}
        loading={trailLoading}
        error={trailError}
        now={now}
        onRefresh={reloadTrail}
      />
    </div>
  );
}

// A count at the top of the page that is also the filter for the list below:
// pressed, the list shows only that status.
function SummaryCard({
  label,
  value,
  tint,
  text,
  ring,
  selected,
  onSelect,
  wide = false,
}: {
  wide?: boolean;
  label: string;
  value: number;
  tint: string;
  text: string;
  ring: string;
  selected: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-pressed={selected}
      className={`${wide ? 'col-span-2 md:col-span-1' : ''} w-full text-left bg-white rounded-lg shadow p-3 md:p-4 transition hover:shadow-md focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 ${
        selected ? `ring-2 ${ring}` : ''
      }`}
    >
      <div className="flex items-center justify-between">
        <div>
          <p className="text-sm text-gray-600">{label}</p>
          <p className={`text-2xl font-bold ${text}`}>{value}</p>
        </div>
        <div className={`${tint} p-2 md:p-3 rounded-lg`}>
          <Package className={`w-5 h-5 md:w-6 md:h-6 ${text}`} />
        </div>
      </div>
    </button>
  );
}

// The statuses a shipper can filter by, in the order the cards show them.
const STATUS_CARDS: { status: LoadStatus; label: string; tint: string; text: string; ring: string }[] = [
  { status: 'available', label: 'Available', tint: 'bg-green-100', text: 'text-green-600', ring: 'ring-green-500' },
  { status: 'matched', label: 'Matched', tint: 'bg-blue-100', text: 'text-blue-600', ring: 'ring-blue-500' },
  { status: 'fulfilled', label: 'Fulfilled', tint: 'bg-emerald-100', text: 'text-emerald-600', ring: 'ring-emerald-500' },
  { status: 'cancelled', label: 'Cancelled', tint: 'bg-yellow-100', text: 'text-yellow-600', ring: 'ring-yellow-500' },
];

// Ported from the mbh-2 distributor prototype (distributor/src/pages/
// LoadsList.tsx). Wired to mbh-3's loadsForShipper + the cancelLoad dispatch.
export default function LoadsList() {
  const app = useApp();
  const navigate = useNavigate();
  const location = useLocation();
  const shipperTenantId = app.selected?.tenantId ?? null;
  const { loading, loads, reload } = useShipperLoads(shipperTenantId);

  // Confirmation carried here by Create Load when it closes itself. Read once
  // at mount and then dropped from history, so a later back/forward does not
  // re-announce a load posted minutes ago.
  const [flash] = useState(() => (location.state as { flash?: string; warning?: string | null } | null) ?? null);
  useEffect(() => {
    if (flash !== null) navigate('/', { replace: true, state: null });
  }, [flash, navigate]);

  const [trackedLoadId, setTrackedLoadId] = useState<string | null>(null);
  const [cancellingId, setCancellingId] = useState<string | null>(null);
  const [backfillingId, setBackfillingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function handleCancel(load: ShipperLoad): Promise<void> {
    if (load.status !== 'available' || shipperTenantId === null) return;
    setCancellingId(load.loadId);
    setError(null);
    const res = await dispatchAction(
      app.auth.getIdToken,
      'cancelLoad',
      { shipperTenantId, loadId: load.loadId },
      genRequestId()
    );
    if (res.ok) reload();
    else setError(res.error.message);
    setCancellingId(null);
  }

  // Repair: this load's job reached 'delivered' before the closeJob
  // mechanism existed, so it never got queued to close — see
  // needsClosureBackfill's doc comment. Queues it now for THIS load only;
  // the drain closes it within its next ~1-minute tick.
  async function handleBackfillClosure(load: ShipperLoad): Promise<void> {
    if (shipperTenantId === null) return;
    setBackfillingId(load.loadId);
    setError(null);
    const res = await dispatchAction(
      app.auth.getIdToken,
      'backfillCloseJobs',
      { tenantId: shipperTenantId, loadId: load.loadId },
      genRequestId()
    );
    if (res.ok) reload();
    else setError(res.error.message);
    setBackfillingId(null);
  }

  const count = (status: string) => loads.filter((l) => l.status === status).length;
  // Null shows every load; pressing the chosen card again goes back to all.
  const [statusFilter, setStatusFilter] = useState<LoadStatus | null>(null);
  const shown = statusFilter === null ? loads : loads.filter((l) => l.status === statusFilter);
  const filterLabel = STATUS_CARDS.find((c) => c.status === statusFilter)?.label ?? '';

  if (loading) {
    return (
      <div className={PAGE}>
        <div className="flex items-center justify-center h-64">
          <div className="text-gray-600">Loading loads...</div>
        </div>
      </div>
    );
  }

  return (
    <div className={PAGE}>
      <div className="mb-8">
        <h1 className="text-3xl font-bold text-gray-900 mb-2">All Loads</h1>
        <p className="text-gray-600">Manage and monitor all created loads</p>
      </div>

      {flash?.flash !== undefined && (
        <div className="mb-6 p-4 bg-green-50 border border-green-200 rounded-lg text-green-800">{flash.flash}</div>
      )}
      {flash?.warning != null && (
        <div className="mb-6 p-4 bg-amber-50 border border-amber-200 rounded-lg text-amber-800">{flash.warning}</div>
      )}

      {error && (
        <div className="mb-6 p-4 bg-red-50 border border-red-200 rounded-lg text-red-800">{error}</div>
      )}

      {/* Two to a row on a phone, Total across the foot, so the filters
          don't push the loads off the first screen. */}
      <div className="grid grid-cols-2 md:grid-cols-5 gap-3 md:gap-4 mb-8">
        {STATUS_CARDS.map((card) => (
          <SummaryCard
            key={card.status}
            label={card.label}
            value={count(card.status)}
            tint={card.tint}
            text={card.text}
            ring={card.ring}
            selected={statusFilter === card.status}
            onSelect={() => setStatusFilter((prev) => (prev === card.status ? null : card.status))}
          />
        ))}
        <SummaryCard
          wide
          label="Total Loads"
          value={loads.length}
          tint="bg-gray-100"
          text="text-gray-900"
          ring="ring-gray-400"
          selected={statusFilter === null}
          onSelect={() => setStatusFilter(null)}
        />
      </div>

      {statusFilter !== null && (
        <div className="mb-4 flex items-center justify-between gap-3 text-sm text-gray-600">
          <p>
            Showing {filterLabel.toLowerCase()} loads ({shown.length} of {loads.length})
          </p>
          <button
            type="button"
            onClick={() => setStatusFilter(null)}
            className="font-medium text-blue-600 hover:text-blue-700"
          >
            Show all
          </button>
        </div>
      )}

      <div className="grid grid-cols-1 gap-4">
        {shown.map((load) => (
          <JobCard key={load.loadId}>
            <JobCardRoute
              badge={<JobCardStatusBadge status={load.status} />}
              adr={load.adrRequired}
              origin={load.origin}
              destination={load.destination}
            />
            <JobCardPayment amount={formatGbp(load.priceGbpPence)} />
            {load.status === 'available' && load.fuelHold !== null && (
              <JobCardSection>
                <div role="alert" className="flex items-start gap-2 p-3 rounded-lg bg-red-50 border border-red-200 text-sm text-red-800">
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>
                    <strong>Off the board.</strong> On the {load.fuelHold.distanceMiles}-mile route, {formatGbp(load.priceGbpPence)} is
                    below the diesel for the run. Cancel it and post it again at{' '}
                    {formatGbp(load.fuelHold.minimumPence)} or more.
                  </span>
                </div>
              </JobCardSection>
            )}
            <JobCardSection>
              <div className="grid grid-cols-2 md:grid-cols-5 gap-4">
                <div>
                  <div className="text-xs text-gray-500">Distance</div>
                  <div className="font-medium text-gray-900">
                    {load.distanceMiles !== null ? `${load.distanceMiles} miles` : 'Calculating…'}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <Weight className="w-4 h-4 text-gray-500" />
                  <div>
                    <div className="text-xs text-gray-500">Weight</div>
                    <div className="font-medium text-gray-900">{load.weightKg.toLocaleString()} kg</div>
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <Box className="w-4 h-4 text-gray-500" />
                  <div>
                    <div className="text-xs text-gray-500">Pallets</div>
                    <div className="font-medium text-gray-900">{load.palletCount}</div>
                  </div>
                </div>
                <div>
                  <div className="text-xs text-gray-500">Pickup</div>
                  <div className="font-medium text-gray-900">{load.pickupBy}</div>
                  <div className="text-xs text-gray-600 mt-0.5 flex items-center gap-1">
                    <Clock className="w-3 h-3" />
                    {load.pickupTime}
                  </div>
                </div>
                <div>
                  <div className="text-xs text-gray-500">Delivery</div>
                  <div className="font-medium text-gray-900">{load.deliverBy}</div>
                  <div className="text-xs text-gray-600 mt-0.5 flex items-center gap-1">
                    <Clock className="w-3 h-3" />
                    {load.deliveryTime}
                  </div>
                </div>
                <LoadVehicleDetails sizes={load.vehicleSizes} types={load.vehicleTypes} />
              </div>
            </JobCardSection>

            <CarrierDetails load={load} />

            <JobCardActions>
              {TRACKABLE_STATUSES.includes(load.status) && (
                <button
                  onClick={() => setTrackedLoadId((prev) => (prev === load.loadId ? null : load.loadId))}
                  className="w-full sm:flex-1 bg-blue-600 text-white px-4 py-2 rounded-lg font-medium hover:bg-blue-700 transition-colors flex items-center justify-center gap-2"
                >
                  <Navigation className="w-4 h-4" />
                  {trackedLoadId === load.loadId ? 'Hide Route' : 'View Route'}
                </button>
              )}
              {load.status === 'fulfilled' && (
                <button
                  onClick={() => navigate('/create', { state: { reuseFrom: reuseFieldsFrom(load) } })}
                  className="w-full sm:w-auto px-4 py-2 border border-blue-300 text-blue-600 rounded-lg font-medium hover:bg-blue-50 transition-colors flex items-center justify-center gap-2"
                  title="Start a new load with this one's addresses filled in"
                >
                  <Copy className="w-4 h-4" />
                  Reuse this load
                </button>
              )}
              {load.status === 'matched' && load.needsClosureBackfill && (
                <button
                  onClick={() => void handleBackfillClosure(load)}
                  disabled={backfillingId === load.loadId}
                  className="w-full sm:w-auto px-4 py-2 border border-emerald-300 text-emerald-700 rounded-lg font-medium hover:bg-emerald-50 transition-colors disabled:opacity-50 flex items-center justify-center gap-2"
                  title="This load's job was delivered but never marked fulfilled — fix it"
                >
                  <Wrench className="w-4 h-4" />
                  {backfillingId === load.loadId ? 'Fixing…' : 'Mark as fulfilled'}
                </button>
              )}
              <button
                onClick={() => void handleCancel(load)}
                disabled={load.status !== 'available' || cancellingId === load.loadId}
                className="w-full sm:w-auto px-4 py-2 border border-red-300 text-red-600 rounded-lg font-medium hover:bg-red-50 transition-colors disabled:opacity-30 disabled:cursor-not-allowed disabled:hover:bg-transparent flex items-center justify-center gap-2"
                title={load.status === 'available' ? 'Cancel load' : 'Only available loads can be cancelled'}
              >
                <XCircle className="w-4 h-4" />
                {cancellingId === load.loadId ? 'Cancelling...' : 'Cancel Load'}
              </button>
            </JobCardActions>

            {/* Only a load still on offer is worth posting about. */}
            {load.status === 'available' && (
              <div className="mt-3">
                <ShareLoad
                  tenantId={shipperTenantId}
                  loadId={load.loadId}
                  getIdToken={app.auth.getIdToken}
                  summary={{
                    origin: { town: load.originAddress.town, postcode: load.originAddress.postcode },
                    destination: { town: load.destinationAddress.town, postcode: load.destinationAddress.postcode },
                    pickupBy: load.pickupBy,
                    priceGbpPence: load.priceGbpPence,
                    vehicleSizes: load.vehicleSizes,
                    vehicleTypes: load.vehicleTypes,
                    adrRequired: load.adrRequired,
                  }}
                />
              </div>
            )}

            {trackedLoadId === load.loadId && (
              <JobCardSection>
                <LoadRouteMap
                  origin={load.origin}
                  destination={load.destination}
                  loadId={load.loadId}
                  shipperTenantId={shipperTenantId}
                />
              </JobCardSection>
            )}
          </JobCard>
        ))}
      </div>

      {loads.length === 0 && (
        <div className="bg-white rounded-lg shadow-md p-12 text-center">
          <Package className="w-16 h-16 text-gray-300 mx-auto mb-4" />
          <h3 className="text-lg font-medium text-gray-900 mb-2">No loads created yet</h3>
          <p className="text-gray-600">Create your first load to get started</p>
        </div>
      )}
      {loads.length > 0 && shown.length === 0 && (
        <div className="bg-white rounded-lg shadow-md p-12 text-center">
          <Package className="w-16 h-16 text-gray-300 mx-auto mb-4" />
          <h3 className="text-lg font-medium text-gray-900 mb-2">No {filterLabel.toLowerCase()} loads</h3>
          <button
            type="button"
            onClick={() => setStatusFilter(null)}
            className="font-medium text-blue-600 hover:text-blue-700"
          >
            Show all loads
          </button>
        </div>
      )}
    </div>
  );
}
