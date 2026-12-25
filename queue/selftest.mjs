// Proves the queue's tests can fail. Each fault in DRIVER_FAULTS is planted in the driver
// (QUEUE_FAULT), and the test case named for it must fail. A planted fault that every
// case survives means those cases prove nothing, and this exits non-zero.
// The workflow lint gets the same treatment: each bad fixture must be refused.
//
//   node queue/selftest.mjs            each fault against the case that must catch it
//   node queue/selftest.mjs --full     each fault against every case (slow)
//   node queue/selftest.mjs no-retry   one fault
//   node queue/selftest.mjs --lane lab every fault, planted in the lab lane's driver
//
// A fault is planted in the main lane's driver unless it names its lanes (`lanes`, in
// DRIVER_FAULTS): the faults about lanes are planted in each lane they name.
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DRIVER_FAULTS } from './driver.mjs';
import { lint, structure } from './lint-workflows.mjs';
import { workDir } from './lab.mjs';
import { laneNamed } from './lanes.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const full = args.includes('--full');
const only = args.includes('--lane') ? laneNamed(args.splice(args.indexOf('--lane'), 2)[1]).name : '';
const names = args.filter((arg) => !arg.startsWith('--'));
const WORK = workDir();
if (names.some((name) => !DRIVER_FAULTS[name])) { console.error(`unknown fault; known: ${Object.keys(DRIVER_FAULTS).join(', ')}`); process.exit(2); }
// One entry per fault and lane it is planted in.
const faults = Object.entries(DRIVER_FAULTS).filter(([name]) => !names.length || names.includes(name))
  .flatMap(([name, fault]) => (only ? [only].filter((lane) => !fault.lanes || fault.lanes.includes(lane)) : fault.lanes || ['main']).map((lane) => [`${name}${lane === 'main' ? '' : `, in the ${lane} lane`}`, { ...fault, name, lane }]));

const runTests = ({ name: fault, lane }, cases) => new Promise((resolve) => {
  const child = spawn(process.execPath, [path.join(here, 'test.mjs'), ...cases], { env: { ...process.env, QUEUE_FAULT: fault, QUEUE_LANE: lane, WORK: path.join(WORK, `fault-${fault}-${lane}`), JOBS: full ? '2' : '1' } });
  let out = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  child.stderr.on('data', (chunk) => { out += chunk; });
  child.on('close', (status) => resolve({ status, out }));
});

const results = new Map();
let next = 0;
const worker = async () => {
  while (next < faults.length) {
    const [name, fault] = faults[next++];
    results.set(name, await runTests(fault, full ? [] : [fault.caughtBy]));
  }
};
await Promise.all(Array.from({ length: Math.max(1, Number(process.env.JOBS) || Math.min(4, Math.floor(os.availableParallelism() / 2))) }, worker));

let bad = 0;
for (const [name, fault] of faults) {
  const { status, out } = results.get(name);
  const failed = [...out.matchAll(/^FAIL (T\d+)/gm)].map((match) => match[1]);
  const caught = status !== 0 && failed.includes(fault.caughtBy);
  if (!caught) bad++;
  console.log(`${caught ? 'ok  ' : 'FAIL'} ${name}: ${fault.what}: expected ${fault.caughtBy} to fail, ${failed.length ? `failed: ${failed.join(' ')}` : 'nothing failed'}`);
  if (!caught) console.log(out.slice(-1500));
}

if (!names.length) {
  const fixtures = path.join(here, 'fixtures', 'workflows-bad');
  const { findings, files } = lint(fixtures);
  // Each fixture is refused for its own mistake, not for some other one it happens to make.
  // `only`: the fixture is clean apart from it, so the rule is what refuses it.
  const MISTAKE = {
    '41-queue-drain.yml': { says: /trigger pull_request/ },
    '60-env-production.yml': { says: /trigger push/ },
    'another-writer.yml': { says: /statuses: write\. Only/ },
    'check-writer.yml': { says: /checks: write\. Only/ },
    'flow-map.yml': { says: /contents: write\. Only/ },
    'no-permissions.yml': { says: /no top-level permissions/ },
    'quoted-write.yml': { says: /statuses: write\. Only/ },
    'tag-mover.yml': { says: /contents: write\. Only/ },
    'target.yml': { says: /pull_request_target/ },
    'write-all.yml': { says: /permissions: write-all/ },
    'unpinned-action.yml': { says: /pin the action to a full commit id/, only: true },
    'kept-credentials.yml': { says: /a checkout without persist-credentials: false/, only: true },
    'top-level-write.yml': { says: /a write permission at the top level/, only: true },
    'pages-writer.yml': { says: /pages: write\. Only/, only: true },
    'pages-environment.yml': { says: /the github-pages environment\. Only/, only: true },
  };
  for (const file of files) {
    const about = findings.filter((finding) => finding.startsWith(`${file}:`));
    const mistake = MISTAKE[file];
    const refused = Boolean(mistake) && about.some((finding) => mistake.says.test(finding)) && (!mistake.only || about.length === 1);
    if (!refused) bad++;
    console.log(`${refused ? 'ok  ' : 'FAIL'} workflow lint refuses ${file}${mistake ? '' : ' (no mistake is recorded for this fixture)'}`);
    if (!refused) for (const finding of about) console.log(`       ${finding}`);
  }
  if (!files.length) { bad++; console.log('FAIL no bad workflow fixtures found'); }
  // The names: each planted mistake must be named, and the real directory must have none.
  const misnamed = structure(path.join(here, 'fixtures', 'workflows-misnamed')).findings;
  for (const [what, pattern] of [
    ['a required check that no pull request workflow reports', /^required check "exec \/ selftest": no workflow/],
    ['a file with no stage in its name', /^ci\.yml: the file name does not start with a two-digit stage/],
    ['a name that does not carry its file\'s stage', /^30-policy-risk\.yml: its name is "risk"/],
    ['a workflow the queue knows by name that is missing', /^41-queue-drain\.yml: named in queue\/names\.mjs/],
    ['a step whose failure is a verdict, under another name', /^60-env-production\.yml: no step named "the public URL serves this commit, from this run and attempt"/],
  ]) {
    const refused = misnamed.some((finding) => pattern.test(finding));
    if (!refused) bad++;
    console.log(`${refused ? 'ok  ' : 'FAIL'} workflow names: refuses ${what}`);
  }
  const real = structure(path.join(here, '..', '.github', 'workflows')).findings;
  if (real.length) { bad++; console.log(`FAIL workflow names: the real directory has findings: ${real.join('; ')}`); }
}
console.log(bad ? `queue selftest: ${bad} planted fault(s) survived` : 'queue selftest: every planted fault is caught by the case that should catch it');
process.exit(bad ? 1 : 0);
