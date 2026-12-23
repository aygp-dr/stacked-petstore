// The developer check for the agent tools: npm run check:tools. Not part of the gate, and run by no workflow.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from '@playwright/test';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const BASE = process.env.BASE || '/';
const PORT = Number(process.env.PORT || 4173) + 2;
const local = `http://127.0.0.1:${PORT}${BASE}`;

export default defineConfig({
  testDir: '.',
  outputDir: path.join(root, 'test-results'),
  workers: 1,
  retries: 0,
  forbidOnly: true,
  reporter: 'list',
  use: { baseURL: local, browserName: 'chromium', launchOptions: process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {} },
  // Its own build, on its own port, so it never reads or replaces the build the gate checked.
  webServer: { command: 'node build.mjs && node serve.mjs', cwd: root, env: { ...process.env, FAULT: 'none', OUT: 'dist-tools', PORT: String(PORT) }, url: `${local}health.json`, reuseExistingServer: false, timeout: 40000 },
});
