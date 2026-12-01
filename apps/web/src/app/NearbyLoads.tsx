import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, LocateFixed, MapPin, Navigation, Search } from 'lucide-react';
import { adrRefusal, formatGbp, matchesVehicleFilter, type Listing } from '@mbh/domain';
import { useNavigate } from 'react-router-dom';
import { genRequestId } from '@mbh/client';
import { useApp } from './context';
import NearbyMap from './NearbyMap';
import { dispatchAction } from '../lib/dispatch';
import { lookupPostcode, type GeoPoint } from '../lib/geocode';
import {
  RADIUS_OPTIONS_MILES,
  formatMiles,
  loadArea,
  loadRadius,
  saveArea,
  saveRadius,
  withinRadius,
  type RadiusMiles,
} from '../lib/nearby';
import { useNearbyListings } from '../components/useNearbyListings';
import { useAdrStatus } from '../components/useAdrStatus';
import { VehicleFilter, useVehicleFilter } from '../components/VehicleFilter';
import { ShareLoad } from '../components/ShareLoad';
import { ConfirmAcceptLoad } from '../components/ConfirmAcceptLoad';
import {
  AdrAcceptNote,
  JobCard,
  JobCardActions,
  JobCardPayment,
  JobCardRoute,
  JobCardStatusBadge,
  loadVehicleSummary,
} from './JobCard';
import { PAGE } from '../components/page-width';

// "Loads near you": the Map page. An area — around where the phone is, or
// around a postcode the driver types (where they will drop off, say, or when
// the phone has no fix) — a radius they set, and every available load whose
// collection point falls inside it: pinned on a map, and listed nearest
// first, acceptable from here.
//
// The distance is straight-line from the phone to the pickup postcode, the
// same measure the Available Loads list sorts by. It is a "roughly how far"
// filter; the road miles will be more.
export default function NearbyLoads() {
  const app = useApp();
  const navigate = useNavigate();
  const adr = useAdrStatus(app.auth.session?.actorId ?? null);
  const [radius, setRadius] = useState<RadiusMiles>(loadRadius);
  const [selected, setSelected] = useState<string | null>(null);
  const [accepting, setAccepting] = useState<string | null>(null);
  // The load whose Accept was tapped, awaiting the carrier's confirmation.
  const [confirming, setConfirming] = useState<Listing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const cardRefs = useRef(new Map<string, HTMLDivElement | null>());

  // The area's centre: the phone's fix, or a postcode the driver chose.
  const [around, setAround] = useState<'me' | 'postcode'>(() => loadArea().around);
  const [postcodeInput, setPostcodeInput] = useState(() => loadArea().postcode);
  const [postcodePoint, setPostcodePoint] = useState<{ postcode: string; point: GeoPoint } | null>(null);
  const [postcodeState, setPostcodeState] = useState<'idle' | 'looking' | 'not-found' | 'unavailable'>('idle');

  async function findPostcode(postcode: string): Promise<void> {
    const trimmed = postcode.trim().toUpperCase();
    if (trimmed === '') return;
    setPostcodeState('looking');
    const point = await lookupPostcode(trimmed);
    if (point === null) setPostcodeState('not-found');
    else if (point === 'unavailable') setPostcodeState('unavailable');
    else {
      setPostcodePoint({ postcode: trimmed, point });
      setPostcodeState('idle');
      saveArea({ around: 'postcode', postcode: trimmed });
    }
  }

  // Coming back to the page set to a postcode: find it again.
  useEffect(() => {
    if (around === 'postcode' && postcodePoint === null && postcodeInput.trim() !== '') void findPostcode(postcodeInput);
    // Once, on arrival — typing does not search until the driver asks.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function chooseAround(next: 'me' | 'postcode'): void {
    setAround(next);
    if (next === 'me') {
      saveArea({ around: 'me', postcode: postcodeInput.trim().toUpperCase() });
      if (app.location === null && !app.watchingLocation) app.requestLocation();
    }
  }

  const centre: GeoPoint | null = around === 'me' ? app.location : (postcodePoint?.point ?? null);
  // The carrier's vehicle filter (size and type, shared with Available Loads)
  // narrows the board before the radius does, so the map and the list agree.
  const { filter, setFilter } = useVehicleFilter();
  const filtered = useMemo(() => app.listings.filter((l) => matchesVehicleFilter(l, filter)), [app.listings, filter]);
  const ranked = useNearbyListings(filtered, centre);
  const split = useMemo(() => withinRadius(ranked, radius), [ranked, radius]);
  const hasActiveJob = app.job !== null;
  // Why this driver can't take an ADR load yet; null when they can (or when
  // their profile hasn't loaded — the server still decides on accept).
  const adrBlockFor = (load: Listing): string | null =>
    load.adrRequired === true && adr.status !== null ? adrRefusal(adr.status, adr.certificate) : null;

  function chooseRadius(next: RadiusMiles): void {
    setRadius(next);
    saveRadius(next);
  }

  // A pin tapped on the map brings its card into view below.
  useEffect(() => {
    if (selected === null) return;
    cardRefs.current.get(selected)?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
  }, [selected]);

  async function accept(load: Listing): Promise<void> {
    const carrierTenantId = app.selected?.tenantId ?? null;
    if (carrierTenantId === null) {
      setError('Your carrier account is still loading — try again in a moment.');
      return;
    }
    setError(null);
    setAccepting(load.loadId);
    try {
      const res = await dispatchAction(app.auth.getIdToken, 'acceptLoad', { carrierTenantId, loadId: load.loadId }, genRequestId());
      if (res.ok) app.onAccepted();
      else {
        setError(res.error.message);
        app.reloadListings();
      }
    } finally {
      setAccepting(null);
    }
  }

  return (
    <div className={`${PAGE} space-y-6`}>
      {confirming !== null && (
        <ConfirmAcceptLoad
          load={confirming}
          onCancel={() => setConfirming(null)}
          onConfirm={() => {
            const load = confirming;
            setConfirming(null);
            void accept(load);
          }}
        />
      )}
      <div>
        <h1 className="text-3xl font-bold text-gray-900 mb-2">Loads near you</h1>
        <p className="text-gray-600">Backhauls with a collection within your chosen distance — of where you are now, or of a postcode.</p>
      </div>

      <div role="group" aria-label="Search radius" className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium text-gray-700 mr-1">Within</span>
        {RADIUS_OPTIONS_MILES.map((option) => (
          <button
            key={option}
            type="button"
            aria-pressed={radius === option}
            onClick={() => chooseRadius(option)}
            className={`px-3 py-1.5 rounded-full text-sm font-medium transition-colors ${
              radius === option ? 'bg-blue-600 text-white' : 'bg-white border border-gray-300 text-gray-700 hover:bg-gray-50'
            }`}
          >
            {option} miles
          </button>
        ))}
      </div>

      <VehicleFilter filter={filter} onChange={setFilter} />

      <div className="space-y-3">
        <div role="group" aria-label="Search around" className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-medium text-gray-700 mr-1">Around</span>
          <button
            type="button"
            aria-pressed={around === 'me'}
            onClick={() => chooseAround('me')}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-sm font-medium transition-colors ${
              around === 'me' ? 'bg-blue-600 text-white' : 'bg-white border border-gray-300 text-gray-700 hover:bg-gray-50'
            }`}
          >
            <LocateFixed className="w-4 h-4" />
            My location
          </button>
          <button
            type="button"
            aria-pressed={around === 'postcode'}
            onClick={() => chooseAround('postcode')}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-sm font-medium transition-colors ${
              around === 'postcode' ? 'bg-blue-600 text-white' : 'bg-white border border-gray-300 text-gray-700 hover:bg-gray-50'
            }`}
          >
            <MapPin className="w-4 h-4" />A postcode
          </button>
        </div>

        {around === 'postcode' && (
          <form
            className="flex flex-wrap items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void findPostcode(postcodeInput);
            }}
          >
            <input
              aria-label="Postcode to search around"
              value={postcodeInput}
              onChange={(e) => setPostcodeInput(e.target.value)}
              placeholder="e.g. M17 1WS"
              autoCapitalize="characters"
              className="px-3 py-2 border border-gray-300 rounded-lg uppercase w-40 outline-none focus:ring-2 focus:ring-blue-500"
            />
            <button
              type="submit"
              disabled={postcodeState === 'looking' || postcodeInput.trim() === ''}
              className="inline-flex items-center gap-1.5 bg-blue-600 text-white px-4 py-2 rounded-lg text-sm font-medium hover:bg-blue-700 disabled:opacity-60"
            >
              <Search className="w-4 h-4" />
              {postcodeState === 'looking' ? 'Finding…' : 'Show loads'}
            </button>
            {postcodeState === 'not-found' && (
              <p role="alert" className="w-full text-sm text-red-700">
                We couldn’t find that postcode — check it and try again.
              </p>
            )}
            {postcodeState === 'unavailable' && (
              <p role="alert" className="w-full text-sm text-red-700">
                Couldn’t look that postcode up just now — check your signal and try again.
              </p>
            )}
          </form>
        )}
      </div>

      {around === 'me' && app.location === null && (
        <div className="bg-blue-50 border border-blue-200 rounded-2xl p-6 space-y-3">
          <div className="flex items-start gap-3">
            <MapPin className={`w-5 h-5 text-blue-600 shrink-0 mt-0.5 ${app.watchingLocation ? 'animate-pulse' : ''}`} />
            <p className="text-sm text-blue-900">
              {app.watchingLocation
                ? 'Waiting for a GPS signal — this can take a few seconds outdoors, longer indoors. Or search around a postcode instead.'
                : 'To show loads around you, the app needs your location. It is used on this phone to measure distances. Or search around a postcode instead.'}
            </p>
          </div>
          {!app.watchingLocation && (
            <button
              type="button"
              onClick={app.requestLocation}
              className="bg-blue-600 text-white px-4 py-2 rounded-lg text-sm font-medium hover:bg-blue-700"
            >
              Enable location
            </button>
          )}
          {app.locationError !== null && (
            <p className="flex items-start gap-2 text-sm text-red-700">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              {app.locationError}
            </p>
          )}
        </div>
      )}

      {centre !== null && (
        <NearbyMap
          centre={centre}
          centreLabel={around === 'me' ? 'You are here' : (postcodePoint?.postcode ?? '')}
          radiusMiles={radius}
          loads={split.inside}
          onSelect={setSelected}
        />
      )}

      {hasActiveJob && (
        <div className="bg-amber-50 border border-amber-200 rounded-lg p-4 flex items-center gap-3">
          <AlertCircle className="w-5 h-5 text-amber-600 shrink-0" />
          <p className="text-sm text-amber-800">
            You have a job in progress. Finish it on the Active Jobs page before accepting another.
          </p>
        </div>
      )}

      {error !== null && (
        <div role="alert" className="bg-red-50 border border-red-200 rounded-lg p-4 flex items-center gap-3">
          <AlertCircle className="w-5 h-5 text-red-600 shrink-0" />
          <p className="text-sm text-red-800">{error}</p>
        </div>
      )}

      {centre !== null && (
        <section className="space-y-3">
          <h2 className="text-lg font-bold text-gray-900">
            {split.inside.length === 0
              ? `No loads within ${radius} miles`
              : `${split.inside.length} load${split.inside.length === 1 ? '' : 's'} within ${radius} miles`}
            {around === 'postcode' && postcodePoint !== null && (
              <span className="font-normal text-gray-600"> of {postcodePoint.postcode}</span>
            )}
          </h2>
          {split.outside > 0 && (
            <p className="text-sm text-gray-600">
              {split.outside} more further away
              {radius < RADIUS_OPTIONS_MILES[RADIUS_OPTIONS_MILES.length - 1] ? ' — widen the distance to see them.' : '.'}
            </p>
          )}
          {split.unplaced > 0 && (
            <p className="text-sm text-gray-500">
              {split.unplaced} still being placed on the map — they appear once their collection postcode is found.
            </p>
          )}

          <div className="grid gap-4">
            {split.inside.map(({ listing, distanceMeters }) => (
              <div
                key={listing.loadId}
                ref={(el) => {
                  cardRefs.current.set(listing.loadId, el);
                }}
                className={selected === listing.loadId ? 'ring-2 ring-blue-500 rounded-2xl' : ''}
              >
                <JobCard>
                  <JobCardRoute
                    badge={<JobCardStatusBadge status="available" />}
                    adr={listing.adrRequired === true}
                    origin={`${listing.origin.town}, ${listing.origin.postcode}`}
                    destination={`${listing.destination.town}, ${listing.destination.postcode}`}
                  />
                  {distanceMeters !== null && (
                    <div className="mt-2 inline-flex items-center gap-1.5 rounded-full bg-blue-50 px-2.5 py-0.5 text-sm font-medium text-blue-700">
                      <Navigation className="w-3.5 h-3.5" />
                      Collection {formatMiles(distanceMeters)} {around === 'me' ? 'away' : `from ${postcodePoint?.postcode ?? ''}`}
                    </div>
                  )}
                  <JobCardPayment amount={formatGbp(listing.priceGbpPence)} />
                  <p className="mt-2 text-sm text-gray-600">
                    {listing.palletCount} pallets · {listing.weightKg.toLocaleString('en-GB')} kg · collect by{' '}
                    {listing.pickupBy}
                  </p>
                  {loadVehicleSummary(listing.vehicleSizes, listing.vehicleTypes) !== null && (
                    <p className="mt-1 text-sm text-gray-600">
                      <span className="text-gray-500">Vehicle:</span>{' '}
                      {loadVehicleSummary(listing.vehicleSizes, listing.vehicleTypes)}
                    </p>
                  )}
                  {adrBlockFor(listing) !== null && (
                    <AdrAcceptNote
                      message={adrBlockFor(listing) ?? ''}
                      onOpenProfile={() => navigate('/profile', { state: { addAdr: true } })}
                    />
                  )}
                  <JobCardActions>
                    <button
                      type="button"
                      onClick={() => setConfirming(listing)}
                      disabled={hasActiveJob || accepting === listing.loadId || adrBlockFor(listing) !== null}
                      className="w-full sm:flex-1 bg-blue-600 text-white px-4 py-2 rounded-lg font-medium hover:bg-blue-700 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      {accepting === listing.loadId ? 'Accepting…' : 'Accept Load'}
                    </button>
                  </JobCardActions>
                  <div className="mt-3">
                    <ShareLoad
                      tenantId={app.selected?.tenantId ?? null}
                      loadId={listing.loadId}
                      summary={listing}
                      getIdToken={app.auth.getIdToken}
                    />
                  </div>
                </JobCard>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
