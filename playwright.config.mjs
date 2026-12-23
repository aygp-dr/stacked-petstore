import fs from 'node:fs';
import { defineConfig } from '@playwright/test';

// E2E_URL set: test a deployed site. Unset: build output served on loopback.
const BASE = process.env.BASE || '/';
const PORT = Number(process.env.PORT || 4173);
const OUT = process.env.OUT || 'dist';
const local = (port) => `http://127.0.0.1:${port}${BASE}`;
const url = process.env.E2E_URL ? (process.env.E2E_URL.endsWith('/') ? process.env.E2E_URL : `${process.env.E2E_URL}/`) : local(PORT);

// The journeys run against the site in both states of the agent-tools flag: as data/flags.json has it, which is
// the build the other stages checked, and flipped, which is a second build made and served here. No page in these
// tests has a tool registry, so in both states the tools' code must do nothing and the journeys must not notice it.
// That is all this says about the feature: the site still works with it in. Whether a tool works is not tested.
const built = JSON.parse(fs.readFileSync('data/flags.json', 'utf8')).webmcp ? 'on' : 'off';
const flipped = built === 'on' ? 'off' : 'on';

export default defineConfig({
  testDir: 'e2e',
  workers: 1,
  retries: 0,
  forbidOnly: true,
  reporter: 'list',
  // CHROME_PATH: use an already-installed browser instead of Playwright's own build.
  use: { browserName: 'chromium', launchOptions: process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {} },
  projects: process.env.E2E_URL
    ? [{ name: `deployed, flag ${built}`, use: { baseURL: url }, metadata: { flag: built } }]
    : [
      { name: `flag ${built}, as built`, use: { baseURL: local(PORT) }, metadata: { flag: built } },
      { name: `flag ${flipped}, built again`, use: { baseURL: local(PORT + 1) }, metadata: { flag: flipped } },
    ],
  webServer: process.env.E2E_URL ? undefined : [
    { command: 'node serve.mjs', url: `${local(PORT)}health.json`, reuseExistingServer: false, timeout: 20000 },
    { command: 'node build.mjs && node serve.mjs', env: { ...process.env, OUT: `${OUT}-flag-${flipped}`, FLAG_WEBMCP: flipped, PORT: String(PORT + 1) }, url: `${local(PORT + 1)}health.json`, reuseExistingServer: false, timeout: 40000 },
  ],
});
