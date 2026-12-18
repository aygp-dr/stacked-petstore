// Planted faults. Each one breaks exactly one stage of the pipeline; selftest.mjs
// proves the stage that should catch it does, and the stages before it don't.
// FAULT in the environment wins; otherwise fault.json at the repo root, if present.
import fs from 'node:fs';

export const FAULTS = {
  'bad-data':      { caughtBy: 'lint-src',  what: 'two pets share an id' },
  'build-crash':   { caughtBy: 'build',     what: 'the build exits non-zero' },
  'broken-link':   { caughtBy: 'lint-dist', what: 'the nav links to a page that does not exist' },
  'adopt-missing': { caughtBy: 'e2e',       what: 'pet pages render without the adopt button' },
  'js-error':      { caughtBy: 'e2e',       what: 'app.js throws on load; every page still returns 200' },
  'wrong-sha':     { caughtBy: 'smoke',     what: 'production serves a different build than the one deployed (deploy builds only)' },
};

export function fault() {
  const fromEnv = process.env.FAULT;
  if (fromEnv !== undefined) return fromEnv === 'none' ? '' : fromEnv;
  if (fs.existsSync('fault.json')) return JSON.parse(fs.readFileSync('fault.json', 'utf8')).fault || '';
  return '';
}

const current = fault();
if (current && !FAULTS[current]) { console.error(`unknown fault: ${current}`); process.exit(2); }
