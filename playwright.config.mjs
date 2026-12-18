import { defineConfig } from '@playwright/test';

// E2E_URL set: test a deployed site. Unset: build output served on loopback.
const BASE = process.env.BASE || '/';
const PORT = Number(process.env.PORT || 4173);
const local = `http://127.0.0.1:${PORT}${BASE}`;
const url = process.env.E2E_URL ? (process.env.E2E_URL.endsWith('/') ? process.env.E2E_URL : `${process.env.E2E_URL}/`) : local;

export default defineConfig({
  testDir: 'e2e',
  workers: 1,
  retries: 0,
  forbidOnly: true,
  reporter: 'list',
  // CHROME_PATH: use an already-installed browser instead of Playwright's own build.
  use: { baseURL: url, browserName: 'chromium', launchOptions: process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {} },
  webServer: process.env.E2E_URL ? undefined : { command: 'node serve.mjs', url: `${local}health.json`, reuseExistingServer: false, timeout: 20000 },
});
