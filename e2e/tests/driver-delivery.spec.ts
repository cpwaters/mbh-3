import { test, expect, type Page } from '@playwright/test';
import {
  E2E,
  getDeliveryPhotoRefs,
  getJobStatus,
  getLoadStatus,
  seedInvite,
  seedRoutePoint,
  seedStop,
  seedTrackingPause,
  storageObjectExists,
} from '../support/admin.js';

// A minimal valid 1x1 PNG — the "photo of the delivered goods". Inline so
// there is no binary fixture to maintain.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
);

async function signIn(page: Page, email: string, password: string): Promise<void> {
  await page.goto('/app/');
  await expect(page.getByText('Sign in to your driver account')).toBeVisible();
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
}

async function signUp(page: Page, firstName: string, surname: string, email: string, password: string): Promise<void> {
  await page.getByLabel('First Name').fill(firstName);
  await page.getByLabel('Surname').fill(surname);
  await page.getByLabel('Email Address').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByLabel('Confirm Password').fill(password);
  await page.getByRole('button', { name: 'Create Account', exact: true }).click();
}

// The app is a multi-page SPA now; delivery lives on the Active Jobs page.
async function goToActiveJobs(page: Page): Promise<void> {
  await page.getByRole('link', { name: 'Active Jobs' }).click();
  // exact: the page title "Active Jobs" must not also match "No Active Jobs".
  await expect(page.getByRole('heading', { name: 'Active Jobs', exact: true })).toBeVisible();
}

// Delivery is location-gated now: the Mark delivered card only appears once the
// device's GPS shows it has reached the destination (≥95% of the journey).
// Grant permission and park the device on the job's destination so the gate
// clears; the app auto-resumes tracking when permission is already granted.
async function arriveAtDestination(page: Page, latitude: number, longitude: number): Promise<void> {
  await page.context().grantPermissions(['geolocation']);
  await page.context().setGeolocation({ latitude, longitude });
}

// Simulate a device where the driver has denied location access. Playwright's
// default (ungranted) permission state is "prompt", not "denied" — a real
// watchPosition() call just hangs forever under automation, since there's no
// UI for headless Chromium to click "Block" on. So the only way to actually
// reach the app's PERMISSION_DENIED path is to stub the API to behave the way
// a real denial does.
async function denyGeolocation(page: Page): Promise<void> {
  await page.addInitScript(() => {
    window.navigator.geolocation.watchPosition = (_success, error) => {
      if (error) {
        setTimeout(
          () =>
            error({
              code: 1,
              message: 'User denied Geolocation',
              PERMISSION_DENIED: 1,
              POSITION_UNAVAILABLE: 2,
              TIMEOUT: 3,
            } as GeolocationPositionError),
          0
        );
      }
      return 1;
    };
    window.navigator.geolocation.clearWatch = () => {};
  });
}
// job-e2e (Trafford → Leith) and the browse job (Avonmouth → Cardiff) destinations.
const LEITH = { latitude: 55.9758, longitude: -3.1706 };
const PRESTON = { latitude: 53.7632, longitude: -2.7031 };
const CARDIFF = { latitude: 51.4816, longitude: -3.1791 };

test('the landing page opens a door for each trade, and one for returning users', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Fill your empty return legs.' })).toBeVisible();

  // A haulier's door lands on the carrier sign-up.
  await page.getByRole('link', { name: /I haul loads/ }).click();
  await expect(page.getByText('Create your carrier account')).toBeVisible();

  // A shipper's door lands on theirs.
  await page.goto('/');
  await page.getByRole('link', { name: /I ship loads/ }).click();
  await expect(page.getByText('Create your shipper account')).toBeVisible();

  // And someone who already has an account can just sign in.
  await page.goto('/');
  await page.getByRole('link', { name: 'Sign in' }).click();
  await expect(page.getByText('Sign in to your driver account')).toBeVisible();
});

test('a shipper posts a load through the distributor UI', async ({ page }) => {
  await signIn(page, E2E.shipperEmail, E2E.shipperPassword);
  await expect(page.getByRole('heading', { name: 'All Loads' })).toBeVisible();
  await page.getByRole('link', { name: 'Create Load' }).click();
  await expect(page.getByRole('heading', { name: 'Create New Load' })).toBeVisible();

  // Nothing filled in yet: the form names what is missing rather than
  // silently doing nothing.
  await page.getByRole('button', { name: 'Create Load' }).click();
  await expect(page.getByRole('alert')).toContainText('fields still need filling in');

  await page.locator('#source_company_name').fill('Tesco DC');
  await page.locator('#source_street').fill('10 Distribution Way');
  await page.locator('#source_city').fill('Trafford');
  await page.locator('#source_postcode').fill('M17 1WS');
  await page.locator('#source_contact_name').fill('John Smith');
  await page.locator('#source_contact_email').fill('john@tesco.test');
  await page.locator('#destination_company_name').fill('Asda Leith');
  await page.locator('#destination_street').fill('5 Harbour Road');
  await page.locator('#destination_city').fill('Leith');
  await page.locator('#destination_postcode').fill('EH6 6JJ');
  await page.locator('#destination_contact_name').fill('Sarah Johnson');
  await page.locator('#destination_contact_email').fill('sarah@asda.test');
  await page.locator('#description').fill('Mixed pallets');
  await page.locator('#weight_kg').fill('14200');
  await page.locator('#pallet_count').fill('16');
  await page.locator('#price').fill('680');
  await page.locator('#pickup_date').fill('2026-08-02');
  await page.locator('#pickup_time').fill('09:00');
  await page.locator('#delivery_date').fill('2026-08-03');
  await page.locator('#delivery_time').fill('17:00');
  // One vehicle size is compulsory: it sets the minimum price.
  await page.getByRole('radio', { name: 'Artic' }).check();

  await page.getByRole('button', { name: 'Create Load' }).click();

  // The form closes itself and returns to All Loads, where the new load is
  // already listed — no second navigation by hand.
  await expect(page.getByRole('heading', { name: 'All Loads' })).toBeVisible();
  await expect(page.getByText('Load posted.')).toBeVisible();
  await expect(page.getByText('Trafford, M17 1WS')).toBeVisible();
});

test('every page has its own URL, and a refresh stays on it', async ({ page }) => {
  await signIn(page, E2E.shipperEmail, E2E.shipperPassword);
  await expect(page.getByRole('heading', { name: 'All Loads' })).toBeVisible();
  await expect(page).toHaveURL(/\/app\/?$/);

  await page.getByRole('link', { name: 'Fleet' }).click();
  await expect(page).toHaveURL(/\/app\/vehicles$/);

  // The real test of the rewrite AND of not redirecting before the tenant is
  // known: /vehicles exists only for a shipper, so a reload that renders the
  // route table too early would bounce the address bar back to /app/.
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Fleet' })).toBeVisible();
  await expect(page).toHaveURL(/\/app\/vehicles$/);

  // Typed straight into the address bar, not navigated to.
  await page.goto('/app/addresses');
  await expect(page.getByRole('heading', { name: 'Address Book' })).toBeVisible();

  // Back goes where the browser's back button should.
  await page.goBack();
  await expect(page.getByRole('heading', { name: 'Fleet' })).toBeVisible();
});

test('a driver keeps their page across a refresh too', async ({ page }) => {
  await signIn(page, E2E.joblessEmail, E2E.joblessPassword);
  await page.getByRole('link', { name: 'Driving Time' }).click();
  await expect(page).toHaveURL(/\/app\/driving$/);

  await page.reload();
  await expect(page).toHaveURL(/\/app\/driving$/);
  await expect(page.getByRole('heading', { name: 'Driving Time', level: 1 })).toBeVisible();
});

test('an invitation link lets exactly one company in', async ({ page }) => {
  // The founder mints a link.
  await signIn(page, E2E.founderEmail, E2E.founderPassword);
  await page.getByRole('link', { name: 'Admin' }).click();
  // exact: the overview card links here too, and its name carries its blurb.
  await page.getByRole('link', { name: 'Invitations', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Invitations' })).toBeVisible();
  await page.getByLabel('Who is this for?').fill('Pennine Transport');
  await page.getByRole('button', { name: 'New invitation' }).click();

  await expect(page.getByText('Unused')).toBeVisible();
  const link = await page.locator('code', { hasText: '/app/invite/' }).first().textContent();
  if (link === null) throw new Error('no invitation link rendered');
  const invitePath = new URL(link).pathname;
  await page.getByRole('button', { name: 'Logout' }).click();
  await expect(page.getByText('Sign in to your driver account')).toBeVisible();

  // Someone new opens it, makes an account, and gets their company.
  const newcomer = `invited-${Date.now()}@haulier.test`;
  await page.goto(invitePath);
  await expect(page.getByText('Create your driver account')).toBeVisible();
  await signUp(page, 'Pat', 'Newcomer', newcomer, 'test-password-new');

  await expect(page.getByText(/invitation is valid/i)).toBeVisible();
  await page.getByLabel(/company name/i).fill('Pennine Transport');
  await page.getByLabel(/carrier/i).check();
  await page.getByRole('button', { name: /create company/i }).click();
  await expect(page.getByRole('heading', { name: 'Available Loads' })).toBeVisible();

  // And it is spent: a second person following the same link is refused.
  await page.getByRole('button', { name: 'Logout' }).click();
  await expect(page.getByText('Sign in to your driver account')).toBeVisible();
  const second = `second-${Date.now()}@haulier.test`;
  await page.goto(invitePath);
  await signUp(page, 'Second', 'Comer', second, 'test-password-two');

  await expect(page.getByRole('alert')).toContainText(/already been used/i);
});

test('a stranger can set a company up from the homepage, no invitation needed', async ({ page }) => {
  // The whole journey the homepage promises: door -> account -> company ->
  // their own page.
  await page.goto('/');
  await page.getByRole('link', { name: /I haul loads/ }).click();
  await signUp(page, 'Walk', 'In', `walkin-${Date.now()}@haulier.test`, 'test-password-walk');

  await expect(page.getByRole('heading', { name: 'Create your company' })).toBeVisible();
  await page.getByLabel(/company name/i).fill('Walk-In Haulage');
  // The door they came through pre-selected what kind of company this is.
  await expect(page.getByLabel(/carry loads \(carrier\)/i)).toBeChecked();
  await page.getByRole('button', { name: /create company/i }).click();

  await expect(page.getByRole('heading', { name: 'Available Loads' })).toBeVisible();
});

test('a carrier can invite a company in from their profile', async ({ page }) => {
  await signIn(page, E2E.joblessEmail, E2E.joblessPassword);
  await page.getByRole('link', { name: 'Profile' }).click();
  await expect(page.getByRole('heading', { name: 'My Profile' })).toBeVisible();

  await page.getByRole('button', { name: 'Invite a company' }).click();
  await expect(page.getByText(/expires in 7 days/i)).toBeVisible();

  const link = await page.locator('code', { hasText: '/app/invite/' }).first().textContent();
  if (link === null) throw new Error('no invitation link rendered');

  // The link a member hands out is a real one: it gets a company in.
  await page.getByRole('button', { name: 'Logout' }).click();
  await expect(page.getByText('Sign in to your driver account')).toBeVisible();
  await page.goto(new URL(link).pathname);
  await signUp(page, 'Vouched', 'For', `vouched-${Date.now()}@haulier.test`, 'test-password-vouch');

  await expect(page.getByText(/invitation is valid/i)).toBeVisible();
  await page.getByLabel(/company name/i).fill('Vouched Haulage');
  await page.getByLabel(/carrier/i).check();
  await page.getByRole('button', { name: /create company/i }).click();
  await expect(page.getByRole('heading', { name: 'Available Loads' })).toBeVisible();
});

test('the guide explains how it works', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('link', { name: 'How it works' }).click();
  await expect(page.getByRole('heading', { name: 'How MyBackHaul works' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'For drivers — the 30-second moment' })).toBeVisible();
});

test('a user in multiple tenants switches which they act as', async ({ page }) => {
  await signIn(page, E2E.multiEmail, E2E.multiPassword);
  const switcher = page.getByLabel('Acting as');
  await expect(switcher).toBeVisible();

  await switcher.selectOption(E2E.shipperTenantId);
  await expect(page.getByRole('heading', { name: 'All Loads' })).toBeVisible();

  await switcher.selectOption(E2E.carrierTenantId);
  await expect(page.getByRole('heading', { name: 'All Loads' })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Available Loads' })).toBeVisible();
});

test('Available Loads explains why "Enable location" failed, instead of doing nothing', async ({ page }) => {
  // Runs before the next test accepts the seeded browse load, so
  // listings.length > 0 and the banner (and its "Enable location" button)
  // actually renders.
  await denyGeolocation(page);
  await signIn(page, E2E.joblessEmail, E2E.joblessPassword);
  await expect(page.getByRole('heading', { name: 'Available Loads' })).toBeVisible();
  await page.getByRole('button', { name: 'Enable location' }).click();
  await expect(page.getByText(/Location access was denied/)).toBeVisible();
});

test('a carrier shares a load, and the link opens it for someone who is not signed in', async ({ page, browser }) => {
  await signIn(page, E2E.joblessEmail, E2E.joblessPassword);
  await expect(page.getByRole('heading', { name: 'Available Loads' })).toBeVisible();
  const row = page.locator('div.rounded-lg.shadow-md').filter({ hasText: 'Avonmouth' }).first();
  await row.getByRole('button', { name: 'Share' }).click();
  const url = (await row.getByTestId('share-url').textContent()) ?? '';
  expect(url).toMatch(/\/l\/[0-9A-Za-z]{8}$/);

  // A stranger's browser: no account, no session. The short link is served by
  // the hosting rewrite and read through the public rules.
  const stranger = await browser.newContext();
  const visitor = await stranger.newPage();
  await visitor.goto(new URL(url).pathname);
  await expect(visitor.getByText('Backhaul available')).toBeVisible();
  await expect(visitor.getByRole('heading', { level: 1 })).toContainText('Avonmouth');
  await expect(visitor.getByRole('heading', { level: 1 })).toContainText('Cardiff');
  // Not signed in, so taken as new: the sign-up pages first.
  await expect(visitor.getByRole('link', { name: /Join as a haulier/ })).toHaveAttribute('href', '/app/signup/carrier');
  await expect(visitor.getByRole('link', { name: /Join as a shipper/ })).toHaveAttribute('href', '/app/signup/shipper');
  await visitor.getByRole('link', { name: /Join as a haulier/ }).click();
  await expect(visitor).toHaveURL(/\/app\/signup\/carrier$/);
  await stranger.close();
});

test('a carrier browses available loads and accepts one', async ({ page }) => {
  // Park at the destination first: after accepting, GPS progress drives the
  // job accepted → collected → in_transit and clears the delivery gate.
  await arriveAtDestination(page, CARDIFF.latitude, CARDIFF.longitude);
  await signIn(page, E2E.joblessEmail, E2E.joblessPassword);
  // No active job -> the carrier sees the browse (loads read from Firestore).
  await expect(page.getByRole('heading', { name: 'Available Loads' })).toBeVisible();
  // The prototype JobCard shows origin/destination on separate lines.
  const row = page.locator('div.rounded-lg.shadow-md').filter({ hasText: 'Avonmouth' }).first();
  await expect(row).toBeVisible();
  await expect(row).toContainText('Cardiff');

  await row.getByRole('button', { name: 'Accept Load' }).click();
  // A dialog asks first; confirm it.
  const confirm = page.getByRole('dialog', { name: 'Accept this load?' });
  await expect(confirm).toContainText('Avonmouth');
  await confirm.getByRole('button', { name: 'Accept load' }).click();

  // Accepted -> the driver now has an active delivery on the Active Jobs page.
  // GPS progress advances the real status to in_transit, so the location-gated
  // Mark delivered card appears.
  await goToActiveJobs(page);
  await expect(page.getByRole('heading', { name: 'Mark delivered' })).toBeVisible();
});

test('a shipper cancels an available load and views a matched one\'s route', async ({ page }) => {
  await signIn(page, E2E.shipperEmail, E2E.shipperPassword);
  await page.getByRole('link', { name: 'All Loads' }).click();
  await expect(page.getByRole('heading', { name: 'All Loads' })).toBeVisible();

  // Cancel the still-available load posted earlier in the suite.
  const availableRow = page.locator('div.rounded-lg.shadow-md').filter({ hasText: 'Trafford' }).first();
  await expect(availableRow).toBeVisible();
  await availableRow.getByRole('button', { name: 'Cancel Load' }).click();
  await expect(availableRow.getByText('Cancelled', { exact: true })).toBeVisible();
  await expect(availableRow.getByRole('button', { name: 'Cancel Load' })).toBeDisabled();

  // "View Route"/"Hide Route" only offers on a trackable (post-available)
  // load — the browse load the carrier just accepted is now 'matched'.
  const matchedRow = page.locator('div.rounded-lg.shadow-md').filter({ hasText: 'Avonmouth' }).first();
  await expect(matchedRow).toBeVisible();
  await expect(matchedRow.getByRole('button', { name: 'View Route' })).toBeVisible();
  await matchedRow.getByRole('button', { name: 'View Route' }).click();
  await expect(matchedRow.getByRole('button', { name: 'Hide Route' })).toBeVisible();
  await matchedRow.getByRole('button', { name: 'Hide Route' }).click();
  await expect(matchedRow.getByRole('button', { name: 'View Route' })).toBeVisible();
});

test('a shipper sees where their load actually got to, and when it was last seen', async ({ page }) => {
  // The whole read path against real Firestore and real rules — which is
  // where this breaks if it breaks: a `jobs` query the rules refuse passes
  // every unit test and fails for every real shipper.
  const recordedAt = new Date().toISOString();
  await seedRoutePoint(E2E.browseLoadId, { lat: 51.49, lng: -2.69, at: recordedAt });

  await signIn(page, E2E.shipperEmail, E2E.shipperPassword);
  await page.getByRole('link', { name: 'All Loads' }).click();
  const matchedRow = page.locator('div.rounded-lg.shadow-md').filter({ hasText: 'Avonmouth' }).first();
  await matchedRow.getByRole('button', { name: 'View Route' }).click();

  // Not "live" — when it was last seen.
  await expect(matchedRow.getByText(/last seen/i)).toBeVisible();
});

test('a stopped load says so, instead of just going quiet', async ({ page }) => {
  // Breadcrumbs are distance-triggered, so a parked vehicle produces none —
  // the stop has to be stated or it looks like a driver who closed the app.
  const since = new Date(Date.now() - 42 * 60 * 1000).toISOString();
  await seedRoutePoint(E2E.browseLoadId, { lat: 51.49, lng: -2.69, at: since });
  await seedStop(E2E.browseLoadId, since);

  await signIn(page, E2E.shipperEmail, E2E.shipperPassword);
  await page.getByRole('link', { name: 'All Loads' }).click();
  const matchedRow = page.locator('div.rounded-lg.shadow-md').filter({ hasText: 'Avonmouth' }).first();
  await matchedRow.getByRole('button', { name: 'View Route' }).click();

  await expect(matchedRow.getByText(/stopped for 42 minutes/i)).toBeVisible();
});

test('a paused tracker is named as the driver’s choice, not left as a silent gap', async ({ page }) => {
  await seedTrackingPause(E2E.browseLoadId);

  await signIn(page, E2E.shipperEmail, E2E.shipperPassword);
  await page.getByRole('link', { name: 'All Loads' }).click();
  const matchedRow = page.locator('div.rounded-lg.shadow-md').filter({ hasText: 'Avonmouth' }).first();
  await matchedRow.getByRole('button', { name: 'View Route' }).click();

  await expect(matchedRow.getByText(/driver paused tracking/i)).toBeVisible();
  await expect(matchedRow.getByText(/resumes when the load is moving again/i)).toBeVisible();
});

test('a driver can pause and resume tracking on their active job', async ({ page }) => {
  await arriveAtDestination(page, LEITH.latitude, LEITH.longitude);
  await signIn(page, E2E.email, E2E.password);
  await goToActiveJobs(page);

  await page.getByRole('button', { name: 'Pause tracking' }).click();
  // The bargain is stated on the driver's screen too, not just the shipper's.
  await expect(page.getByText(/not being recorded/i)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Resume tracking' })).toBeVisible();

  await page.getByRole('button', { name: 'Resume tracking' }).click();
  await expect(page.getByRole('button', { name: 'Pause tracking' })).toBeVisible();
});

test('the founder switches a carrier’s tracking off, and its driver’s job says so', async ({ page }) => {
  const trackingSwitch = () => page.getByRole('switch', { name: 'Location tracking for Waters Haulage' });
  // Wait for the sign-in screen: navigating before sign-out lands reloads
  // the app still signed in as the previous user.
  const signOut = async () => {
    await page.getByRole('button', { name: 'Logout' }).click();
    await expect(page.getByText('Sign in to your driver account')).toBeVisible();
  };
  const openWaters = async () => {
    await signIn(page, E2E.founderEmail, E2E.founderPassword);
    await page.getByRole('link', { name: 'Admin' }).click();
    await page.getByRole('link', { name: 'Companies', exact: true }).click();
    await page.getByText('Waters Haulage').first().click();
  };

  await openWaters();
  await trackingSwitch().click();
  await expect(trackingSwitch()).toHaveAttribute('aria-checked', 'false');
  await signOut();

  await signIn(page, E2E.email, E2E.password);
  await goToActiveJobs(page);
  await expect(page.getByText(/tracking is switched off for this job/i)).toBeVisible();
  // Nothing to pause when nothing is being recorded.
  await expect(page.getByRole('button', { name: 'Pause tracking' })).toHaveCount(0);
  await signOut();

  // Back on, so the journeys after this one run on a tracked job.
  await openWaters();
  await trackingSwitch().click();
  await expect(trackingSwitch()).toHaveAttribute('aria-checked', 'true');
});

test('the active job is read from Firestore and shows its route', async ({ page }) => {
  await arriveAtDestination(page, LEITH.latitude, LEITH.longitude);
  await signIn(page, E2E.email, E2E.password);
  await goToActiveJobs(page);
  await expect(page.getByRole('heading', { name: 'Mark delivered' })).toBeVisible();
  // The route shows on both the job card and the delivery card — first is fine.
  await expect(page.getByText('Trafford, M17 1WS').first()).toBeVisible();
  await expect(page.getByText('Leith, EH6 6JJ').first()).toBeVisible();
  // After accepting, the driver sees the full collection/delivery name + address.
  await expect(page.getByText('Tesco Distribution')).toBeVisible();
  await expect(page.getByText('10 Distribution Way, Trafford, M17 1WS')).toBeVisible();
  await expect(page.getByText('Asda Leith')).toBeVisible();
});

test('driving-time timers keep running when navigating away and back', async ({ page }) => {
  await signIn(page, E2E.email, E2E.password);
  await page.getByRole('link', { name: 'Driving Time' }).click();
  await expect(page.getByRole('heading', { name: 'Driving Time', level: 1 })).toBeVisible();

  const firstCard = page.locator('.bg-white.rounded-lg.shadow-md.p-6.border').first();
  await expect(firstCard.getByRole('button', { name: 'Start' })).toBeVisible();
  await firstCard.getByRole('button', { name: 'Start' }).click();
  await expect(firstCard.getByRole('button', { name: 'Pause' })).toBeVisible();
  await page.waitForTimeout(1500); // let it tick at least once before navigating away

  // Navigate away — this page's component unmounts (React Router), so the
  // countdown must be owned above the page, not in local component state,
  // or it would reset to the default on remount.
  await goToActiveJobs(page);
  await page.waitForTimeout(2000);
  await page.getByRole('link', { name: 'Driving Time' }).click();
  await expect(page.getByRole('heading', { name: 'Driving Time', level: 1 })).toBeVisible();

  const firstCardAfter = page.locator('.bg-white.rounded-lg.shadow-md.p-6.border').first();
  // Still running (not reset to a fresh "Start"), and the displayed time is
  // not back at the untouched default — it kept counting down in the
  // background while the page was unmounted.
  await expect(firstCardAfter.getByRole('button', { name: 'Pause' })).toBeVisible();
  await expect(firstCardAfter.locator('.text-5xl')).not.toHaveText('04:30:00');
});

test('capture refuses to submit without the required proof', async ({ page }) => {
  await arriveAtDestination(page, LEITH.latitude, LEITH.longitude);
  await signIn(page, E2E.email, E2E.password);
  await goToActiveJobs(page);
  await expect(page.getByRole('heading', { name: 'Mark delivered' })).toBeVisible();
  await page.getByRole('button', { name: 'Record delivery' }).click();
  await expect(page.getByRole('heading', { name: 'Delivery recorded' })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Mark delivered' })).toBeVisible();
});

test('a driver sees earnings from delivered jobs', async ({ page }) => {
  await signIn(page, E2E.email, E2E.password);
  await page.getByRole('link', { name: 'Earnings' }).click();
  await expect(page.getByRole('heading', { name: /Earnings/ })).toBeVisible();

  // The seeded delivered job (Hull → Newport, £915) appears in Recent Trips.
  await expect(page.getByText('Hull → Newport')).toBeVisible();
  await expect(page.getByText('£915.00').first()).toBeVisible();
});

test('a carrier adds a vehicle to their fleet', async ({ page }) => {
  await signIn(page, E2E.joblessEmail, E2E.joblessPassword);
  await page.getByRole('link', { name: 'Profile' }).click();
  await expect(page.getByRole('heading', { name: 'My Profile' })).toBeVisible();
  await page.getByRole('button', { name: 'Add Vehicle' }).first().click();
  await expect(page.getByRole('heading', { name: 'Add Vehicle' })).toBeVisible();

  await page.getByLabel('Make *', { exact: true }).fill('Volvo');
  await page.getByLabel('Model *', { exact: true }).fill('FH16');
  await page.getByLabel('Year *', { exact: true }).fill('2021');
  await page.getByLabel('Registration Number *', { exact: true }).fill('MB03 HAL');
  await page.getByLabel('Vehicle Type *', { exact: true }).selectOption('rigid');
  await page.getByLabel('Vehicle Configuration *', { exact: true }).selectOption('flatbed');
  await page.getByRole('button', { name: 'Add Vehicle' }).click();

  // Back on Profile, the new vehicle shows in the fleet.
  await expect(page.getByRole('heading', { name: 'My Profile' })).toBeVisible();
  await expect(page.getByText('MB03 HAL')).toBeVisible();
  await expect(page.getByText('Volvo FH16')).toBeVisible();
});

test('a shipper keeps its own fleet, and a trailer is known by its number', async ({ page }) => {
  await signIn(page, E2E.shipperEmail, E2E.shipperPassword);
  await page.getByRole('link', { name: 'Fleet' }).click();
  await expect(page.getByRole('heading', { name: 'Fleet' })).toBeVisible();

  await page.getByRole('button', { name: 'Add vehicle' }).click();
  await expect(page.getByRole('heading', { name: 'Add Vehicle' })).toBeVisible();

  // A trailer is asked only for what it has: no plate, make, model or year.
  await page.getByLabel('Vehicle Type *', { exact: true }).selectOption('trailer');
  await expect(page.getByLabel('Registration Number *', { exact: true })).toHaveCount(0);
  await page.getByLabel('Trailer Number *', { exact: true }).fill('TR-114');
  await page.getByLabel('Vehicle Configuration *', { exact: true }).selectOption('curtain sider');
  await page.getByRole('button', { name: 'Add Vehicle' }).click();

  // The shipper's own fleet now holds it, headed by its number.
  await expect(page.getByRole('heading', { name: 'Fleet' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'TR-114' })).toBeVisible();
  await expect(page.getByText('Curtain Sider')).toBeVisible();
});

test('a shipper imports a fleet from a CSV', async ({ page }) => {
  await signIn(page, E2E.shipperEmail, E2E.shipperPassword);
  await page.getByRole('link', { name: 'Fleet' }).click();
  await page.getByRole('button', { name: 'Import' }).click();
  await expect(page.getByRole('heading', { name: 'Import fleet' })).toBeVisible();

  // One good row of each shape, and one that cannot be imported.
  const csv = [
    'vehicleType,vehicleConfiguration,registration,trailerNumber,make,model,year',
    'rigid,box,GH78 IJK,,DAF,LF,2022',
    'trailer,flatbed,,TR-220,,,',
    'trailer,flatbed,,,,,',
  ].join('\n');
  await page.setInputFiles('#fleet_file', { name: 'fleet.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });

  // Everything is checked before anything is sent.
  await expect(page.getByText('2 ready to import, 1 to fix')).toBeVisible();
  await expect(page.getByText(/Trailer number is missing/)).toBeVisible();

  await page.getByRole('button', { name: 'Import 2 vehicles' }).click();

  // Back on the fleet, with both new records really in Firestore.
  await expect(page.getByRole('heading', { name: 'Fleet' })).toBeVisible();
  await expect(page.getByText('2 vehicles imported.')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'TR-220' })).toBeVisible();
  await expect(page.getByText('GH78 IJK')).toBeVisible();
});

test('a user edits their account profile', async ({ page }) => {
  await signIn(page, E2E.joblessEmail, E2E.joblessPassword);
  await page.getByRole('link', { name: 'Profile' }).click();
  await expect(page.getByRole('heading', { name: 'My Profile' })).toBeVisible();
  await page.getByRole('button', { name: 'Edit Profile' }).click();
  await expect(page.getByRole('heading', { name: 'Edit Profile' })).toBeVisible();

  await page.getByLabel('Username *', { exact: true }).fill('nadia');
  await page.getByLabel('First Name *', { exact: true }).fill('Nadia');
  await page.getByLabel('Last Name *', { exact: true }).fill('Driver');
  await page.getByLabel('Email *', { exact: true }).fill('nadia@example.com');
  await page.getByLabel('Company Name *', { exact: true }).fill('Solo Haulage');
  await page.getByLabel('Street *', { exact: true }).fill('1 Depot Road');
  await page.getByLabel('City *', { exact: true }).fill('Leeds');
  await page.getByLabel('Postcode *', { exact: true }).fill('LS1 1AA');
  await page.getByLabel('Contact Name *', { exact: true }).fill('Nadia Driver');
  await page.getByLabel('Contact Email *', { exact: true }).fill('nadia@example.com');
  await page.getByRole('button', { name: 'Save Profile' }).click();

  // On success the confirmation shows, then it returns to the profile.
  await expect(page.getByText('Profile saved successfully!')).toBeVisible();
});

test('a new user creates their company and lands on the dashboard', async ({ page }) => {
  // Own the precondition: an invitation is one-use, so this test mints a
  // fresh one rather than trusting a shared seed to still be unspent.
  await seedInvite(E2E.newbieInviteId);
  await signIn(page, E2E.newbieEmail, E2E.newbiePassword);
  // Wait for the sign-in to actually land before navigating: goto is a full
  // page load, and firing it mid-sign-in races Firebase writing the session
  // to IndexedDB — the reload then comes up signed out.
  await expect(page.getByRole('heading', { name: 'Create your company' })).toBeVisible();

  // Joining is by invitation: arrive through the link they were sent.
  await page.goto(`/app/invite/${E2E.newbieInviteId}`);
  await expect(page.getByRole('heading', { name: 'Create your company' })).toBeVisible();
  await expect(page.getByText(/invitation is valid/i)).toBeVisible();

  await page.getByLabel('Company name').fill('Solo Haulage Ltd');
  await page.getByLabel('Post loads (shipper)').check();
  await page.getByRole('button', { name: 'Create company' }).click();

  // Onboarded: the app refreshes memberships, selects the new shipper tenant,
  // and the distributor app (All Loads) renders.
  await expect(page.getByRole('heading', { name: 'All Loads' })).toBeVisible();
});

test('the founder reaches a back office, and the app itself carries no founder chrome', async ({ page }) => {
  await signIn(page, E2E.founderEmail, E2E.founderPassword);

  // The toolbar that used to sit across every screen is gone.
  await expect(page.getByText('Founder', { exact: true })).toHaveCount(0);

  await page.getByRole('link', { name: 'Admin' }).click();
  await expect(page.getByRole('heading', { name: 'MyBackHaul admin' })).toBeVisible();
  if (process.env.SHOT_PATH) await page.screenshot({ path: process.env.SHOT_PATH, fullPage: true });

  // The sign-up previews live in there now.
  await page.getByRole('link', { name: 'Carrier sign-up' }).click();
  await expect(page.getByText('Create your carrier account')).toBeVisible();

  await page.goto('/app/admin');
  await page.getByRole('link', { name: 'Shipper sign-up' }).click();
  await expect(page.getByText('Create your shipper account')).toBeVisible();
});

test('the back office reads the whole marketplace through the real rules', async ({ page }) => {
  // The component tests stub the reader; this is the proof that the
  // founder's cross-company list reads (tenants, the members collection
  // group, profiles, loads, jobs, the audit feed) are actually allowed.
  await signIn(page, E2E.founderEmail, E2E.founderPassword);
  await page.getByRole('link', { name: 'Admin' }).click();

  await page.getByRole('link', { name: 'Companies', exact: true }).click();
  await expect(page.getByText('Waters Haulage').first()).toBeVisible();
  await expect(page.getByText('Acme Distribution').first()).toBeVisible();

  await page.getByText('Waters Haulage').first().click();
  await expect(page.getByRole('heading', { name: 'Waters Haulage' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Suspend company' })).toBeVisible();

  for (const tab of ['People', 'Loads', 'Jobs', 'Activity']) {
    await page.getByRole('link', { name: tab, exact: true }).click();
    await expect(page.getByRole('heading', { name: tab, exact: true })).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
  }
});

test('a shipper sees their plan and this month’s usage, read through the real rules', async ({ page }) => {
  await signIn(page, E2E.shipperEmail, E2E.shipperPassword);
  await page.getByRole('link', { name: 'Billing' }).click();
  await expect(page.getByRole('heading', { name: 'Billing', exact: true })).toBeVisible();
  // The seeded shipper has no sign-up date, so no trial: the free allowance,
  // one load a month, counted from the real loads collection.
  await expect(page.getByText(/Loads posted this month/)).toBeVisible();
  await expect(page.getByText(/not being enforced yet/)).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('a driver reaches their plan from Profile, and is offered the three Driver plans', async ({ page }) => {
  await signIn(page, E2E.joblessEmail, E2E.joblessPassword);
  await page.getByRole('link', { name: 'Profile' }).first().click();
  await page.getByRole('button', { name: 'Plan & billing' }).click();
  await expect(page.getByRole('heading', { name: 'Billing', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Driver New', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Driver Fleet', exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Driver Pro', exact: true })).toBeVisible();
  await expect(page.getByText('20 pick-ups a month')).toBeVisible();
  // A driver does not post, so there is no posting meter or shipper plans.
  await expect(page.getByText(/Loads posted/)).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Starter' })).toHaveCount(0);
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('the founder sets up billing links from the back office, through dispatch', async ({ page }) => {
  await signIn(page, E2E.founderEmail, E2E.founderPassword);
  await page.getByRole('link', { name: 'Admin' }).click();
  await page.getByRole('link', { name: 'Billing', exact: true }).click();
  await expect(page.getByText('Plans are not enforced yet.')).toBeVisible();

  await page.getByRole('textbox', { name: 'Growth payment link' }).fill('https://buy.stripe.com/e2e_growth');
  await page.getByRole('button', { name: 'Save billing settings' }).click();
  // "Saved." and, once the price read is queued, "Reading from Stripe…" are
  // both status messages.
  await expect(page.getByRole('status').filter({ hasText: 'Saved.' })).toBeVisible();
  // Still not enforced — saving links alone must not lock anyone out.
  await expect(page.getByText('Plans are not enforced yet.')).toBeVisible();

  // Prices are set in Stripe, not here: saving the link queues a read of its
  // price for the drain, which talks to Stripe. The emulator does not run the
  // schedule, so it stays on its way, and there is no price to type.
  await expect(page.getByText('Reading from Stripe…')).toBeVisible();
  await expect(page.getByRole('textbox', { name: /monthly price/ })).toHaveCount(0);

  // Or have the server find every plan's live link in Stripe. Queued for the
  // drain like the price reads, so here it stays on its way.
  await page.getByRole('button', { name: 'Fill links from Stripe' }).click();
  await expect(page.getByText('Looking up your live payment links in Stripe…')).toBeVisible();
});

test('the back office turns away anyone who is not the founder', async ({ page }) => {
  // The UI gate is convenience — the server checks every action again — but
  // an ordinary carrier typing the URL should simply land back in their app.
  await signIn(page, E2E.joblessEmail, E2E.joblessPassword);
  // Wait for the session to actually land before navigating: a goto here
  // races Firebase writing it to IndexedDB and lands on /login instead,
  // which would prove nothing about the gate.
  await expect(page.getByRole('button', { name: 'Logout' })).toBeVisible();
  await page.goto('/app/admin');

  await expect(page.getByRole('heading', { name: 'MyBackHaul admin' })).toHaveCount(0);
  // Back in their own app: assert the landing rather than a heading, since
  // which screen '/' is depends on what kind of company they are in.
  await expect(page).toHaveURL(/\/app\/?$/);
  await expect(page.getByRole('link', { name: 'Admin' })).toHaveCount(0);
});

test('the founder completes a job, returning its load to Available Loads', async ({ page }) => {
  await signIn(page, E2E.founderEmail, E2E.founderPassword);
  await goToActiveJobs(page);
  // The founder's active job (Preston -> Blackpool) with the founder-only button.
  await expect(page.getByText('Preston, PR1 2AB').first()).toBeVisible();
  await page.getByRole('button', { name: 'Complete' }).click();

  // The job clears from the driver's view...
  await expect(page.getByRole('heading', { name: 'No Active Jobs' })).toBeVisible();
  // ...the job doc is gone and the load is back in the available pool.
  await expect.poll(() => getJobStatus(E2E.founderJobId), { timeout: 15_000 }).toBeUndefined();
  await expect.poll(() => getLoadStatus(E2E.founderLoadId), { timeout: 15_000 }).toBe('available');
});

test('the Map tab plots the loads near the phone, within a radius the driver sets', async ({ page }) => {
  // Runs after the founder's "Complete" put the Preston load back on offer —
  // with the collection point its enriched load carries. The phone is in
  // Preston.
  await arriveAtDestination(page, PRESTON.latitude, PRESTON.longitude);
  await signIn(page, E2E.joblessEmail, E2E.joblessPassword);
  await page.getByRole('link', { name: 'Map' }).first().click();
  await expect(page.getByRole('heading', { name: 'Loads near you' })).toBeVisible();
  await expect(page.getByRole('heading', { name: /within 25 miles$/ })).toBeVisible();
  // Pinned on the map, from the server's point (no postcode lookup needed)...
  await expect(page.getByTitle('Preston to Blackpool')).toBeVisible();
  // ...and listed under it.
  await expect(page.getByText('Preston, PR1 2AB').first()).toBeVisible();

  await page.getByRole('button', { name: '100 miles' }).click();
  await expect(page.getByRole('heading', { name: /within 100 miles$/ })).toBeVisible();
  await expect(page.getByRole('button', { name: '100 miles' })).toHaveAttribute('aria-pressed', 'true');
});

test('the map offers to share location, and "Not Now" dismisses it', async ({ page }) => {
  await signIn(page, E2E.email, E2E.password);
  await goToActiveJobs(page);
  await page.getByRole('button', { name: 'View Route' }).click();
  await expect(page.getByRole('heading', { name: 'Route Map' })).toBeVisible();

  await expect(page.getByRole('button', { name: 'Start Navigation' })).toBeVisible();
  const [popup] = await Promise.all([
    page.waitForEvent('popup'),
    page.getByRole('button', { name: 'Start Navigation' }).click(),
  ]);
  await popup.close();
  await expect(page.getByText('Share your location?')).toBeVisible();
  await page.getByRole('button', { name: 'Not Now' }).click();
  await expect(page.getByText('Share your location?')).toHaveCount(0);
});

test('the map skips the location prompt once permission is already granted', async ({ page }) => {
  await arriveAtDestination(page, LEITH.latitude, LEITH.longitude);
  await signIn(page, E2E.email, E2E.password);
  await goToActiveJobs(page);
  await page.getByRole('button', { name: 'View Route' }).click();
  // Tracking already resumed from the granted permission, so the button
  // shows "Open Navigation" straight away and the consent modal never opens.
  await expect(page.getByRole('button', { name: 'Open Navigation' })).toBeVisible();

  const [popup] = await Promise.all([
    page.waitForEvent('popup'),
    page.getByRole('button', { name: 'Open Navigation' }).click(),
  ]);
  await popup.close();
  await expect(page.getByText('Share your location?')).toHaveCount(0);
});

// Seeds a queue item directly in IndexedDB the way SyncQueue.drain() leaves one
// after a permanent failure, so the "Needs attention" UI (pages.tsx) can be
// exercised without needing a real failure to occur first. recordRoutePoint on
// the driver's own in-transit job is a legitimate, idempotent replay, so "Try
// again" can genuinely succeed against the emulator, not just flip state.
async function seedFailedQueueItem(page: Page, requestId: string, jobId: string): Promise<void> {
  await page.evaluate(
    async ({ requestId, jobId }) => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        // Version must track packages/providers/indexeddb/src/db.ts's DB_VERSION —
        // opening below the version the app itself already created throws VersionError.
        const req = indexedDB.open('mbh-offline', 2);
        req.onupgradeneeded = () => {
          if (!req.result.objectStoreNames.contains('queue')) {
            req.result.createObjectStore('queue', { keyPath: 'requestId' });
          }
          if (!req.result.objectStoreNames.contains('blobs')) {
            req.result.createObjectStore('blobs');
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction('queue', 'readwrite');
        tx.objectStore('queue').put({
          requestId,
          type: 'recordRoutePoint',
          payload: { carrierTenantId: 'carrier-e2e', jobId, location: { lat: 55.9758, lng: -3.1706 } },
          status: 'failed',
          attempts: 1,
          enqueuedAt: new Date().toISOString(),
          lastError: 'Simulated failure for e2e',
        });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      db.close();
    },
    { requestId, jobId }
  );
}

test('a failed offline record can be discarded', async ({ page }) => {
  await signIn(page, E2E.email, E2E.password);
  // Let the session land before the reload below: reloading first races
  // Firebase persisting it, and lands on the sign-in screen instead.
  await expect(page.getByRole('button', { name: 'Logout' })).toBeVisible();
  await seedFailedQueueItem(page, 'e2e-failed-discard', E2E.jobId);
  // The queue's React state is only read from storage on mount/interval; a
  // reload picks up the item just written directly to IndexedDB.
  await page.reload();
  await goToActiveJobs(page);

  await expect(page.getByText('Waiting to send')).toBeVisible();
  await expect(page.getByText('Needs attention')).toBeVisible();
  await expect(page.getByText('Simulated failure for e2e')).toBeVisible();

  await page.getByRole('button', { name: 'Discard' }).click();
  await expect(page.getByText('Needs attention')).toHaveCount(0);
});

test('a failed offline record can be retried and delivered', async ({ page }) => {
  await signIn(page, E2E.email, E2E.password);
  // Let the session land before the reload below: reloading first races
  // Firebase persisting it, and lands on the sign-in screen instead.
  await expect(page.getByRole('button', { name: 'Logout' })).toBeVisible();
  await seedFailedQueueItem(page, 'e2e-failed-retry', E2E.jobId);
  // The queue's React state is only read from storage on mount/interval; a
  // reload picks up the item just written directly to IndexedDB.
  await page.reload();
  await goToActiveJobs(page);

  await expect(page.getByText('Needs attention')).toBeVisible();
  await page.getByRole('button', { name: 'Try again' }).click();

  // A genuinely valid replay succeeds against the emulator, so the item
  // clears from the queue entirely rather than reappearing as failed.
  await expect(page.getByText('Waiting to send')).toHaveCount(0, { timeout: 15_000 });
});

// Runs LAST — it delivers the seeded job (terminal), so it must not precede the
// tests that need the job still active.
test('the 30-second moment closes the loop to Firestore', async ({ page }) => {
  await arriveAtDestination(page, LEITH.latitude, LEITH.longitude);
  await signIn(page, E2E.email, E2E.password);
  await goToActiveJobs(page);
  await expect(page.getByRole('heading', { name: 'Mark delivered' })).toBeVisible();

  await page.setInputFiles('input[type="file"]', { name: 'pod.png', mimeType: 'image/png', buffer: PNG });
  await expect(page.getByText(/photo\(s\) captured/)).toBeVisible();
  await page.getByPlaceholder('Who took delivery?').fill('J. Smith');

  const canvas = page.locator('canvas');
  await canvas.scrollIntoViewIfNeeded(); // it sits below the job card now
  const box = await canvas.boundingBox();
  if (box === null) throw new Error('signature canvas not found');
  await page.mouse.move(box.x + 30, box.y + 30);
  await page.mouse.down();
  await page.mouse.move(box.x + 150, box.y + 90, { steps: 12 });
  await page.mouse.move(box.x + 260, box.y + 40, { steps: 12 });
  await page.mouse.up();

  await page.getByRole('button', { name: 'Record delivery' }).click();

  // With signal the capture lands immediately, so the job is finished: the
  // driver is handed back to the loads they can pick up next rather than left
  // on a card still claiming to be in transit.
  await expect(page.getByText('Delivery recorded. Nice work.')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Available Loads' })).toBeVisible();

  // The real proof: the authenticated dispatch reached Firestore through the
  // functions emulator and the job is now delivered.
  await expect.poll(() => getJobStatus(E2E.jobId), { timeout: 15_000 }).toBe('delivered');

  // The photo captured offline was a local-blob: ref at submit time — proves
  // the sync queue actually resolved it to a real Storage path (not a
  // placeholder) before dispatch, and that the bytes really landed there.
  const photoRefs = await getDeliveryPhotoRefs(E2E.jobId);
  expect(photoRefs).toHaveLength(1);
  expect(photoRefs![0]).toMatch(new RegExp(`^pod/${E2E.jobId}/.+/0\\.jpg$`));
  await expect(storageObjectExists(photoRefs![0])).resolves.toBe(true);
});
