import { defineConfig, devices } from '@playwright/test';

// Captures documentation screenshots of the real app against the full emulator
// stack. Run by hand via `pnpm docs:screenshots` (not in CI) — it writes PNGs
// into apps/web/public/guide/ for the /guide pages to embed. A phone viewport
// matches the mobile-first driver app.
// The browser's environment, minus unset entries (launchOptions.env takes
// strings only).
function ukEnv(): Record<string, string> {
  return Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined));
}

export default defineConfig({
  testDir: './screenshots',
  globalSetup: './support/global-setup.ts',
  timeout: 45_000,
  workers: 1,
  reporter: 'list',
  use: {
    baseURL: 'http://localhost:5000',
    viewport: { width: 400, height: 860 },
    deviceScaleFactor: 2,
  },
  // The device preset sets its own viewport (1280x720, scale 1), which the
  // guide's layout is built around. UK English, so the form's date and time
  // fields read dd/mm/yyyy and 24-hour: Chrome takes those from LANG.
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        locale: 'en-GB',
        launchOptions: { env: { ...ukEnv(), LANG: 'en_GB.UTF-8', LANGUAGE: 'en_GB' } },
      },
    },
  ],
});
