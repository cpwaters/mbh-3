import { test, expect, type Page } from '@playwright/test';
import { E2E } from '../support/admin.js';

// Writes documentation screenshots to the site's public dir. cwd is e2e/.
const DIR = '../apps/web/public/guide';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
);

// The postcode lookup and the road route come from outside services. Answer
// them here with fixed data, so the guide never depends on those services
// (or on the network the capture runs on) and comes out the same each time.
const POSTCODES: Record<string, { latitude: number; longitude: number }> = {
  M171WS: { latitude: 53.4673, longitude: -2.2915 },
  EH66JJ: { latitude: 55.9758, longitude: -3.1706 },
};
// Trafford to Leith by the M6 and M74, roughly.
const ROUTE: [number, number][] = [
  [-2.2915, 53.4673], [-2.5876, 53.5452], [-2.7, 53.7632], [-2.7976, 54.0466], [-2.7584, 54.6641],
  [-2.9329, 54.8925], [-3.3534, 55.1217], [-3.6879, 55.4916], [-3.3006, 55.9287], [-3.1706, 55.9758],
];
async function stubMapServices(page: Page): Promise<void> {
  await page.route('https://api.postcodes.io/postcodes/**', (route) => {
    const code = decodeURIComponent(new URL(route.request().url()).pathname.split('/').pop() ?? '')
      .replace(/\s+/g, '')
      .toUpperCase();
    const hit = POSTCODES[code];
    return route.fulfill({
      json: hit ? { status: 200, result: { postcode: code, ...hit } } : { status: 404, error: 'Postcode not found' },
    });
  });
  await page.route('https://router.project-osrm.org/**', (route) =>
    route.fulfill({
      json: { code: 'Ok', routes: [{ distance: 347_600, duration: 15_000, geometry: { type: 'LineString', coordinates: ROUTE } }] },
    })
  );
}

async function signIn(page: Page, email: string, password: string): Promise<void> {
  await page.goto('/app/');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
}

test('sign-in screen', async ({ page }) => {
  await page.goto('/app/');
  await expect(page.getByText('Sign in to your driver account')).toBeVisible();
  await page.screenshot({ path: `${DIR}/sign-in.png` });
});

test('shipper — create a load', async ({ page }) => {
  await stubMapServices(page);
  await signIn(page, E2E.shipperEmail, E2E.shipperPassword);
  await expect(page.getByRole('heading', { name: 'All Loads' })).toBeVisible();
  await page.getByRole('link', { name: 'Create Load' }).click();
  await expect(page.getByRole('heading', { name: 'Create New Load' })).toBeVisible();
  // A realistic load, so the guide shows a filled form rather than hints.
  const fields: Record<string, string> = {
    source_company_name: 'Northgate Foods',
    source_street: '10 Distribution Way',
    source_city: 'Trafford',
    source_postcode: 'M17 1WS',
    source_contact_name: 'Sam Patel',
    source_contact_email: 'goods-out@northgate.example',
    destination_company_name: 'Harbour Wholesale',
    destination_street: '5 Harbour Road',
    destination_city: 'Leith',
    destination_postcode: 'EH6 6JJ',
    destination_contact_name: 'Alex Reid',
    destination_contact_email: 'goods-in@harbour.example',
    weight_kg: '14200',
    pallet_count: '16',
    description: 'Ambient groceries, palletised',
    pickup_date: '2026-12-08',
    pickup_time: '09:00',
    delivery_date: '2026-12-08',
    delivery_time: '17:00',
    price: '680',
  };
  for (const [id, value] of Object.entries(fields)) await page.locator(`#${id}`).fill(value);
  // One vehicle size is compulsory: it sets the minimum price.
  await page.getByRole('radio', { name: 'Artic' }).check();
  await page.getByRole('checkbox', { name: 'Box' }).check();
  await page.getByRole('checkbox', { name: 'Invoiced' }).check();
  // The route preview and the estimated distance fill in from the postcodes.
  await expect(page.getByText('Looking up postcodes')).toHaveCount(0);
  await expect(page.locator('#distance')).not.toHaveValue('');
  await page.waitForTimeout(1200); // let the map paint
  await page.screenshot({ path: `${DIR}/post-a-load.png`, fullPage: true });
});

test('carrier — available loads', async ({ page }) => {
  await signIn(page, E2E.joblessEmail, E2E.joblessPassword);
  await expect(page.getByRole('heading', { name: 'Available Loads' })).toBeVisible();
  await page.screenshot({ path: `${DIR}/available-loads.png`, fullPage: true });
});

test('driver — map', async ({ page }) => {
  await signIn(page, E2E.email, E2E.password);
  await page.getByRole('link', { name: 'Map' }).click();
  await expect(page.getByRole('heading', { name: 'Loads near you' })).toBeVisible();
  await page.waitForTimeout(1200); // let the tiles paint
  await page.screenshot({ path: `${DIR}/map.png` });
});

test('driver — mark delivered and confirmation', async ({ page }) => {
  // Delivery is location-gated: park the device at the job's destination (Leith)
  // so the Mark delivered card appears.
  await page.context().grantPermissions(['geolocation']);
  await page.context().setGeolocation({ latitude: 55.9758, longitude: -3.1706 });
  await signIn(page, E2E.email, E2E.password);
  await page.getByRole('link', { name: 'Active Jobs' }).click();
  await expect(page.getByRole('heading', { name: 'Mark delivered' })).toBeVisible();
  // Let the location breadcrumbs the job sends on arrival go first.
  await expect(page.getByText('Waiting to send')).toHaveCount(0, { timeout: 20_000 });
  await page.screenshot({ path: `${DIR}/mark-delivered.png`, fullPage: true });

  await page.setInputFiles('input[type="file"]', { name: 'pod.png', mimeType: 'image/png', buffer: PNG });
  await page.getByPlaceholder('Who took delivery?').fill('J. Smith');
  const canvas = page.locator('canvas');
  await canvas.scrollIntoViewIfNeeded();
  const box = await canvas.boundingBox();
  if (box !== null) {
    await page.mouse.move(box.x + 30, box.y + 30);
    await page.mouse.down();
    await page.mouse.move(box.x + 120, box.y + 80, { steps: 15 });
    await page.mouse.move(box.x + 220, box.y + 50, { steps: 15 });
    await page.mouse.move(box.x + 280, box.y + 100, { steps: 15 });
    await page.mouse.up();
  }
  await page.waitForTimeout(150);
  // No signal, as in a yard: the record is saved on the phone, which is the
  // confirmation the guide shows. (With signal it goes straight back to Home.)
  await page.context().setOffline(true);
  await page.getByRole('button', { name: 'Record delivery' }).click();
  await expect(page.getByRole('heading', { name: 'Delivery recorded' })).toBeVisible();
  await page.screenshot({ path: `${DIR}/delivery-recorded.png` });
});
