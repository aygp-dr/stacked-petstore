// Planted faults. Each one breaks exactly one stage of the pipeline; selftest.mjs
// proves the stage that should catch it does, and the stages before it don't.
// FAULT in the environment wins; otherwise fault.json at the repo root, if present.
import fs from 'node:fs';

export const FAULTS = {
  'bad-data':            { caughtBy: 'lint-src',  what: 'two pets share an id' },
  'unpinned-dependency': { caughtBy: 'deps',      what: 'a dependency is given as a range instead of an exact version' },
  'age-plural':          { caughtBy: 'unit',      what: 'a one-year-old pet is described as "1 years": a logic error no page check looks for' },
  'build-crash':         { caughtBy: 'build',     what: 'the build exits non-zero' },
  'leaked-key':          { caughtBy: 'secrets',   what: 'a built page carries something shaped like a cloud access key' },
  'js-syntax':           { caughtBy: 'check-js',  what: 'the served script does not parse' },
  'broken-link':         { caughtBy: 'lint-dist', what: 'the nav links to a page that does not exist' },
  'unlabelled-input':    { caughtBy: 'a11y',      what: 'the adoption form field has no label' },
  'field-renamed':       { caughtBy: 'contract',  what: 'health.json renames status to state: a breaking change for whoever reads it' },
  'route-removed':       { caughtBy: 'contract',  what: 'the contact page and every link to it are gone, so no link is broken' },
  'tool-renamed':        { caughtBy: 'contract',  what: 'the script offers pet_details where the contract promises get_pet: the count is right and every agent that calls get_pet breaks' },
  'tool-count-over':     { caughtBy: 'contract',  what: 'the served script offers an agent seven tools the contract does not list: more than it lists, and more than its limit of six' },
  'bloat':               { caughtBy: 'budget',    what: 'the served script grows by 20 KB' },
  'stale-visible-form':  { caughtBy: 'e2e',       what: 'set_adoption_request keeps the name beside the form instead of in it: the agent is told it is set and the person does not see it' },
  'submit-always-registered': { caughtBy: 'e2e',  what: 'submit_adoption is offered on every pet page, whether or not there is a request that could be sent' },
  'adopt-missing':       { caughtBy: 'e2e',       what: 'pet pages render without the adopt button' },
  'js-error':            { caughtBy: 'e2e',       what: 'app.js throws on load; every page still returns 200' },
  'wrong-sha':           { caughtBy: 'smoke',     what: 'production serves a different build than the one deployed (deploy builds only)' },
};

export function fault() {
  const fromEnv = process.env.FAULT;
  if (fromEnv !== undefined) return fromEnv === 'none' ? '' : fromEnv;
  if (fs.existsSync('fault.json')) return JSON.parse(fs.readFileSync('fault.json', 'utf8')).fault || '';
  return '';
}

const current = fault();
if (current && !FAULTS[current]) { console.error(`unknown fault: ${current}`); process.exit(2); }
