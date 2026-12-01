import { useMemo } from 'react';
import { BrowserRouter, Routes, Route, Navigate, Outlet } from 'react-router-dom';
import type { DeliverCapture } from '@mbh/client';
import { isJobTracked } from '@mbh/domain';
import { useSyncQueue } from './useSyncQueue';
import { useAuth } from './useAuth';
import { useTenants } from './useTenants';
import { useActiveJob } from './useActiveJob';
import { useListings } from './useListings';
import { useDeviceLocation } from './useDeviceLocation';
import { useJobEndpoints } from './useJobEndpoints';
import { useJobProgressSync } from './useJobProgressSync';
import { useRouteTracking } from './useRouteTracking';
import { useStopDetection } from './useStopDetection';
import { useTrackingPause } from './useTrackingPause';
import { useDrivingTimers } from './useDrivingTimers';
import { haversineMeters, journeyProgress } from '../lib/progress';
import Login from '../app/Login';
import SignUp from '../app/SignUp';
import { AppProvider, type AppData } from '../app/context';
import { Navigation } from '../app/Navigation';
import { Dashboard, ActiveJobsPage } from '../app/pages';
import MapView from '../app/MapView';
import NearbyLoads from '../app/NearbyLoads';
import Earnings from '../app/Earnings';
import DrivingTime from '../app/DrivingTime';
import Profile from '../app/Profile';
import EditProfile from '../app/EditProfile';
import { RoleBanner } from '../app/RoleBanner';
import AddVehicle from '../app/AddVehicle';
import DistributorNavigation from '../app/distributor/Navigation';
import LoadsList from '../app/distributor/LoadsList';
import CreateLoad from '../app/distributor/CreateLoad';
import AddressBook from '../app/distributor/AddressBook';
import Fleet from '../app/distributor/Fleet';
import FleetImport from '../app/distributor/FleetImport';
import Invites from '../app/Invites';
import InviteLanding from '../app/InviteLanding';
import { AdminLayout } from '../app/admin/AdminLayout';
import { AdminHome } from '../app/admin/AdminHome';
import { AdminTools } from '../app/admin/AdminTools';
import { AdminCompanies } from '../app/admin/AdminCompanies';
import { AdminCompany } from '../app/admin/AdminCompany';
import { AdminPeople } from '../app/admin/AdminPeople';
import { AdminLoads } from '../app/admin/AdminLoads';
import { AdminJobs } from '../app/admin/AdminJobs';
import { AdminActivity } from '../app/admin/AdminActivity';
import { AdminBilling } from '../app/admin/AdminBilling';
import { AdminFeatures } from '../app/admin/AdminFeatures';
import Billing from '../app/Billing';
import { PAGE } from './page-width';

// How long a recorded delivery waits to reach the server before the driver
// is told it is saved on the phone and will send itself.
const SEND_WAIT_MS = 8_000;

function LoadingCard() {
  return (
    <div className={PAGE}>
      <div className="bg-white rounded-lg shadow-md border border-gray-200 p-6 text-gray-500">Loading…</div>
    </div>
  );
}

function FullPageSpinner() {
  return (
    <div className="min-h-screen bg-gray-50 flex items-center justify-center">
      <div className="w-8 h-8 border-2 border-blue-600 border-t-transparent rounded-full animate-spin" />
    </div>
  );
}

// The app lives under /app on the static host, so react-router's paths are
// relative to that: '/vehicles' here is '/app/vehicles' in the address bar.
// firebase.json rewrites /app/** to the app's index.html, so opening or
// refreshing a deep link serves the app rather than a 404.
const BASENAME = '/app';

// The signed-in chrome: the role's nav bar plus the matched page. A layout
// route so the carrier/shipper sign-up pages can render full-screen alongside
// it (they're siblings, without the app nav).
function AppLayout({ distributor, loading }: { distributor: boolean; loading: boolean }) {
  return (
    <div className="pb-16 lg:pb-0">
      {distributor ? <DistributorNavigation /> : <Navigation />}
      <RoleBanner />
      {loading ? <LoadingCard /> : <Outlet />}
    </div>
  );
}

// The app island (browser-only). Mirrors the mbh-2 prototype's App.tsx: one
// router, with unauthenticated (/login, /signup) routes when signed out and
// the Navigation + app pages when signed in. Data comes from mbh-3's secure
// backend (readers + dispatch + offline queue), exposed via the app context.
export default function DriverApp() {
  const auth = useAuth();
  const actorId = auth.session?.actorId ?? null;
  const queue = useSyncQueue(auth.getIdToken);
  const tenants = useTenants(actorId);
  const { loading: jobLoading, job, reload: reloadJob, reloadNow: reloadJobNow } = useActiveJob(actorId);
  const selected = tenants.selected;
  const isShipper = selected?.capabilities.includes('shipper') ?? false;
  const isCarrier = selected?.capabilities.includes('carrier') ?? false;
  // A shipper-only tenant sees the distributor app; carriers (incl. dual-cap)
  // see the driver app.
  const showDistributor = isShipper && !isCarrier;
  const listings = useListings(isCarrier);

  // Live device location + the GPS journey progress derived from it. Resolved
  // once here so every page reads the same fix and the driver is prompted for
  // location permission only once.
  const device = useDeviceLocation();
  const endpoints = useJobEndpoints(job);
  const progress = useMemo(() => {
    if (device.location && endpoints.origin && endpoints.destination) {
      return journeyProgress(endpoints.origin, endpoints.destination, device.location);
    }
    return null;
  }, [device.location, endpoints.origin, endpoints.destination]);
  const distanceRemainingMeters = useMemo(() => {
    if (device.location && endpoints.destination) {
      return haversineMeters(device.location, endpoints.destination);
    }
    return null;
  }, [device.location, endpoints.destination]);

  // GPS progress advances the real job status (accepted → collected →
  // in_transit) so a delivery is a legal transition when it's recorded.
  useJobProgressSync(job, progress, auth.getIdToken, reloadJob);

  // Breadcrumbs the full laden route at ~1-mile intervals, through the same
  // offline queue a delivery capture uses.
  // The driver's own switch for location recording. Owned here, above both
  // recorders, so one gate covers everything that reports a position.
  const trackingPause = useTrackingPause(job, device.fix, queue.enqueue);
  // Switched off by MyBackHaul for this job's shipper, carrier or driver:
  // nothing is sent at all — not paused, off. The server drops anything
  // already queued, but the phone should not be sending it in the first place.
  const recordingOff = trackingPause.paused || (job !== null && !isJobTracked(job));

  useRouteTracking(job, device.location, queue.enqueue, recordingOff);

  // ...and says so when it stops, because a distance-triggered breadcrumb
  // trail goes quiet when parked and silence reads the same as a closed app.
  useStopDetection(job, device.fix, queue.enqueue, recordingOff);

  // HGV driving-hours/break countdowns — resolved once here (like device
  // location) so they survive navigating away from the Driving Time page.
  const drivingTimers = useDrivingTimers();

  // Capture is saved to the offline queue first: that is the capture
  // succeeding. Then it tries to send, and re-reads the job: with signal it
  // has reached the server and is no longer active ('delivered' is not an
  // ACTIVE_JOB_STATUS), so the driver's screen must stop showing it as in
  // transit. Returns whether the delivery actually landed. False means it is
  // still queued, and the driver stays where the queue's status is visible.
  //
  // With no signal the send cannot finish (the photo upload keeps retrying),
  // so the driver is told it is saved straight away rather than left on
  // "Saving…". A slow send is given SEND_WAIT_MS; it carries on regardless.
  async function commit(requestId: string, payload: DeliverCapture): Promise<boolean> {
    await queue.save('deliverJob', payload, requestId);
    const landed = (async () => {
      await queue.drainNow();
      return (await reloadJobNow()) === null;
    })().catch(() => false);
    if (typeof navigator !== 'undefined' && !navigator.onLine) return false;
    return Promise.race([landed, new Promise<boolean>((resolve) => setTimeout(() => resolve(false), SEND_WAIT_MS))]);
  }
  function onAccepted() {
    reloadJob();
    listings.reload();
  }

  const app: AppData = {
    auth,
    queue,
    tenants: tenants.tenants,
    selected,
    selectTenant: tenants.select,
    reloadTenants: tenants.reload,
    isShipper,
    isCarrier,
    job,
    reloadJob,
    listings: listings.listings,
    reloadListings: listings.reload,
    commit,
    onAccepted,
    location: device.location,
    tracking: device.tracking,
    watchingLocation: device.watching,
    locationError: device.error,
    requestLocation: device.requestLocation,
    progress,
    distanceRemainingMeters,
    drivingTimers,
    trackingPause,
  };

  // Auth resolves from IndexedDB on a refresh; until it does we cannot tell a
  // signed-in reload from a signed-out one, and guessing would bounce the
  // driver to /login and lose the page they were on.
  if (!auth.ready) return <FullPageSpinner />;

  const loading = tenants.loading || jobLoading || listings.loading;

  return (
    <AppProvider value={app}>
      <BrowserRouter basename={BASENAME}>
        <div className="min-h-screen bg-gray-50">
          {auth.session === null ? (
            <Routes>
              {/* An invitation is nearly always opened by someone with no
                  account yet, so this has to resolve before sign-in. */}
              <Route path="/invite/:inviteId" element={<InviteLanding signedIn={false} />} />
              <Route path="/login" element={<Login auth={auth} />} />
              <Route path="/signup" element={<SignUp auth={auth} />} />
              <Route path="/signup/carrier" element={<SignUp auth={auth} role="carrier" />} />
              <Route path="/signup/shipper" element={<SignUp auth={auth} role="shipper" />} />
              <Route path="*" element={<Navigate to="/login" replace />} />
            </Routes>
          ) : tenants.loading ? (
            // Which routes exist depends on the selected tenant's
            // capabilities. Rendering the table before that is known would
            // send a distributor URL through the catch-all and rewrite the
            // address bar to '/' — exactly what a refresh must not do.
            <FullPageSpinner />
          ) : (
            <>
              <Routes>
                {/* Founder previews (and direct sign-up links): full-screen, no app nav. */}
                <Route path="/signup/carrier" element={<SignUp auth={auth} role="carrier" />} />
                <Route path="/signup/shipper" element={<SignUp auth={auth} role="shipper" />} />
                <Route path="/invite/:inviteId" element={<InviteLanding signedIn />} />

                {/* The founder's back office: its own layout, not the product
                    chrome. AdminLayout turns anyone else away; the server
                    checks again on every action behind it. */}
                <Route path="/admin" element={<AdminLayout />}>
                  <Route index element={<AdminHome />} />
                  <Route path="companies" element={<AdminCompanies />} />
                  <Route path="companies/:tenantId" element={<AdminCompany />} />
                  <Route path="people" element={<AdminPeople />} />
                  <Route path="loads" element={<AdminLoads />} />
                  <Route path="jobs" element={<AdminJobs />} />
                  <Route path="activity" element={<AdminActivity />} />
                  <Route path="billing" element={<AdminBilling />} />
                  <Route path="features" element={<AdminFeatures />} />
                  <Route path="invites" element={<Invites />} />
                  <Route path="tools" element={<AdminTools />} />
                </Route>
                {/* Invitations used to live here, linked from the founder bar.
                    Kept as a redirect so an old bookmark still lands. */}
                <Route path="/invites" element={<Navigate to="/admin/invites" replace />} />
                <Route element={<AppLayout distributor={showDistributor} loading={loading} />}>
                  {showDistributor ? (
                    <>
                      <Route path="/" element={<LoadsList />} />
                      <Route path="/create" element={<CreateLoad />} />
                      <Route path="/addresses" element={<AddressBook />} />
                      <Route path="/vehicles" element={<Fleet />} />
                      <Route path="/vehicles/import" element={<FleetImport />} />
                      <Route path="/vehicles/add" element={<AddVehicle />} />
                      <Route path="/billing" element={<Billing />} />
                      <Route path="/profile" element={<Profile />} />
                      <Route path="/profile/edit" element={<EditProfile />} />
                    </>
                  ) : (
                    <>
                      <Route path="/" element={<Dashboard />} />
                      <Route path="/active" element={<ActiveJobsPage />} />
                      {/* The Map tab is loads near you; an active job's route
                          has its own page, reached from the job card. */}
                      <Route path="/map" element={<NearbyLoads />} />
                      <Route path="/map/route" element={<MapView />} />
                      <Route path="/driving" element={<DrivingTime />} />
                      <Route path="/earnings" element={<Earnings />} />
                      <Route path="/billing" element={<Billing />} />
                      <Route path="/profile" element={<Profile />} />
                      <Route path="/profile/edit" element={<EditProfile />} />
                      <Route path="/vehicles/add" element={<AddVehicle />} />
                    </>
                  )}
                  <Route path="*" element={<Navigate to="/" replace />} />
                </Route>
              </Routes>
            </>
          )}
        </div>
      </BrowserRouter>
    </AppProvider>
  );
}
