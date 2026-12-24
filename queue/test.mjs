// Tests for the queue driver. Each case builds a fresh estate under WORK (a directory
// outside any git checkout), says what must happen, and fails if anything else does.
// After every case the invariants of docs/queue-model.md (I1 to I8) are checked too.
//
//   node queue/test.mjs            every case
//   node queue/test.mjs T03 T07    some cases
//   QUEUE_FAULT=no-rollback node queue/test.mjs    with a fault planted in the driver: must FAIL
//   QUEUE_LANE=lab node queue/test.mjs             the same cases, in the lab lane (queue/lanes.mjs)
//
// A case says `main` and `the production tag` for the branch and tag of the lane it runs in.
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Lab, workDir } from './lab.mjs';
import { config, LABEL } from './driver.mjs';
import { laneNamed, otherLanes } from './lanes.mjs';
import { localScenario, plan } from './scenario.mjs';

const WORK = workDir();
const FAULT = process.env.QUEUE_FAULT || '';
const LANE = laneNamed(process.env.QUEUE_LANE);   // the lane every case runs in
const OTHER = otherLanes(LANE)[0];                // and the one it must leave alone
const REFS = LANE.refs;
const BRANCH = LANE.branch;                       // `main`, in the main lane
const only = process.argv.slice(2);
const cases = [];
const test = (id, title, run) => cases.push({ id, title, run });
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

class Checks {
  constructor() { this.failures = []; this.count = 0; }
  check(label, condition, detail = '') { this.count++; if (!condition) this.failures.push(`${label}${detail ? `: ${detail}` : ''}`); }
  equal(label, got, want) { this.check(label, same(got, want), `got ${JSON.stringify(got)}, wanted ${JSON.stringify(want)}`); }
}

// What must hold after every run, whatever happened in it. `expect` names the exceptions
// a case planted on purpose; an exception is asserted, never skipped.
function invariants(t, lab, expect = {}) {
  const main = lab.main();
  const tag = lab.tag();
  const records = lab.records();
  const halted = lab.ref(REFS.halt) !== null;
  t.check('I1 main and the production tag hold the same tree', expect.outside ? lab.tree(main) !== lab.tree(tag) : lab.tree(main) === lab.tree(tag), `main ${main}, production ${tag}`);
  for (const landed of records.filter((r) => ['landed', 'reset'].includes(r.kind))) {
    t.check(`I2 record ${landed.seq}: the landed commit is the one staging validated`, lab.forge.calls.validate.some((call) => call.ok && call.sha === landed.group_head && call.lane === LANE.name) && landed.main === landed.group_head);
    t.check(`I2 record ${landed.seq}: production served that commit before it landed`, lab.forge.calls.deploy.some((call) => call.ok && call.mode === 'group' && call.sha === landed.group_head && call.lane === LANE.name));
  }
  const baseline = [...records].reverse().find((r) => ['landed', 'clear', 'reset'].includes(r.kind));
  t.check('I3 main is where the queue last left it', expect.outside ? baseline?.main !== main && halted : baseline?.main === main, `main ${main}, last record ${baseline?.main}`);
  // What production answers when asked what it serves: a commit at rest, and something that is not a commit in the middle of a rollout.
  const served = lab.forge.production.answer();
  if (expect.servingUnknown) t.check('I4 exception: production is in a state nobody verified, and the queue is halted for it', served !== tag && halted);
  // The platform failed with a group in production and the rollback could not be carried out either: the
  // log says production is in doubt (its last record that is not `infra` is the intent), and the next run puts it back.
  else if (expect.inDoubt) t.check('I4 exception: production is in doubt, and the log says so with an intent no outcome follows', served !== tag && records.filter((r) => r.kind !== 'infra').at(-1)?.kind === 'intent' && records.at(-1)?.kind === 'infra');
  else {
    t.check('I4 production serves the commit the production tag names', served === tag, `serving ${served}, production tag ${tag}`);
    t.equal('I4 no candidate is left in a slot or taking traffic', [lab.forge.production.candidate, lab.forge.production.weight], [null, 0]);
  }
  t.equal('I5 the log is numbered 1..n', records.map((r) => r.seq), records.map((_, i) => i + 1));
  t.check('I5 the log only grows', same(records.slice(0, lab.seenRecords.length), lab.seenRecords));
  lab.seenRecords = records;
  for (const pr of lab.forge.prs.values()) {
    t.check(`I6 #${pr.number}: its branch is where its author left it`, lab.ref(`refs/heads/${pr.ref}`) === pr.head);
    const merged = lab.forge.state(pr.number) === 'merged';
    t.check(`I7 #${pr.number}: labelled landed exactly when it is on main`, merged === pr.labels.includes(LABEL.landed), `merged ${merged}, labels ${pr.labels}`);
    t.check(`I7 #${pr.number}: one outcome at most`, pr.labels.filter((l) => [LABEL.landed, LABEL.conflict, LABEL.ejected, LABEL.needsOwner].includes(l)).length <= 1, `${pr.labels}`);
    // A pull request is in the log of the lane its base branch belongs to.
    if (merged) t.check(`I7 #${pr.number}: a landing is in the log`, (pr.base === BRANCH ? records : lab.records(OTHER)).some((r) => r.kind === 'landed' && r.prs.some((p) => p.number === pr.number && p.head === pr.head)));
  }
  t.check('I8 halted exactly when the case says so', halted === Boolean(expect.halted), `halt ref ${halted ? 'present' : 'absent'}`);
  if (halted) t.check('I8 the halt is a record in the log', records.some((r) => r.kind === 'halt' && r.reason === expect.halted), `wanted ${expect.halted}, log has ${records.filter((r) => r.kind === 'halt').map((r) => r.reason)}`);
  if (!halted) t.equal('no group ref is left behind', lab.groupRefs(), []);
  // Lanes: whatever this lane's runs did, the other lane's branch, tag, log, halt, group refs and production are where they were.
  t.equal(`the ${OTHER.name} lane was not touched`, lab.snapshot(OTHER), lab.otherRefs);
}

const file = (name) => ({ [`files/${name}.txt`]: `${name}\n` });

// ---------------------------------------------------------------------------------------------

test('T01', 'four clean changes: one group, one validation, one deploy, all land together', async (t, lab) => {
  for (const n of [1, 2, 3, 4]) lab.pr(`feat: change ${n}`, file(`c${n}`));
  const before = lab.main();
  const result = await lab.drive();
  t.equal('the run ends idle', result.state, 'idle');
  t.equal('one validation of all four', lab.validations(), ['1+2+3+4']);
  t.equal('one deploy to production', lab.deploys(), ['group:ok']);
  t.equal('the log: adopt, intent, landed', lab.kinds(), ['clear', 'intent', 'landed']);
  const landed = lab.records().at(-1);
  t.equal('the record names the four', landed.prs.map((p) => p.number), [1, 2, 3, 4]);
  t.equal('the record has old and new main', [landed.old_main, landed.main], [before, lab.main()]);
  t.check('main is the validated commit itself', lab.main() === lab.forge.calls.validate[0].sha);
  t.check('the production tag is that commit', lab.tag() === lab.main());
  t.equal('main gained one merge commit per change', lab.remote(['log', '--first-parent', '--format=%s', `${before}..${lab.main()}`]).split('\n'), [4, 3, 2, 1].map((n) => `feat: change ${n} (#${n})`));
  t.check('each commit names its pull request and head', lab.remote(['log', '-1', '--format=%B', lab.main()]).includes(`Queue-PR: 4\nQueue-Head: ${lab.forge.prs.get(4).head}`));
  for (const n of [1, 2, 3, 4]) {
    t.equal(`#${n} is merged and says so`, [lab.forge.state(n), lab.labels(n)], ['merged', [LABEL.landed]]);
    t.check(`#${n} is told where it landed`, lab.comments(n).includes(`\`${BRANCH}\` is now \`${lab.main()}\``));
  }
  invariants(t, lab);
});

test('T02', 'one member has a planted fault: only it is ejected, the rest land', async (t, lab) => {
  lab.pr('feat: one', file('one'));
  lab.pr('feat: two', file('two'));
  lab.pr('feat: three, broken', { ...file('three'), 'fault.json': '{"fault": "adopt-missing"}\n' });
  lab.pr('feat: four', file('four'));
  await lab.drive();
  t.equal('the group fails, is split, and the single failure is retried once', lab.validations(), ['1+2+3+4', '1+2', '3+4', '3', '3', '4']);
  t.equal('two landings reached production', lab.deploys(), ['group:ok', 'group:ok']);
  t.equal('#1, #2 and #4 are merged', [1, 2, 4].map((n) => lab.forge.state(n)), ['merged', 'merged', 'merged']);
  t.equal('#3 is open and ejected', [lab.forge.state(3), lab.labels(3)], ['open', [LABEL.ejected]]);
  t.check('#3 is told the stage', lab.comments(3).includes('failed at `e2e`') && lab.comments(3).includes('one retry'), lab.comments(3));
  t.check('nothing of #3 is on main', !lab.has(lab.main(), 'fault.json') && !lab.has(lab.main(), 'files/three.txt'));
  t.equal('the log', lab.kinds(), ['clear', 'split', 'intent', 'landed', 'split', 'retry', 'ejected:failed', 'intent', 'landed']);
  t.equal('the ejection names the stage', lab.records().find((r) => r.kind === 'ejected').stage, 'e2e');
  invariants(t, lab);
});

test('T03', 'a fault only production shows: rolled back, split, ejected without a retry', async (t, lab) => {
  lab.pr('feat: fine', file('fine'));
  lab.pr('feat: wrong build in production', { ...file('wrong'), 'fault.json': '{"fault": "wrong-sha"}\n' });
  const before = lab.main();
  await lab.drive();
  t.equal('staging passes every time; nothing is validated twice', lab.validations(), ['1+2', '1', '2']);
  t.equal('production: fail, roll back, #1 lands, #2 fails, roll back', lab.deploys(), ['group:fail', 'rollback:ok', 'group:ok', 'group:fail', 'rollback:ok']);
  t.equal('#1 is merged', lab.forge.state(1), 'merged');
  t.equal('#2 is open and ejected', [lab.forge.state(2), lab.labels(2)], ['open', [LABEL.ejected]]);
  t.check('#2 is told it failed in production and was not retried', lab.comments(2).includes('failed in production') && lab.comments(2).includes('not retried'));
  t.equal('the log', lab.kinds(), ['clear', 'intent', 'rolled-back:production', 'split', 'intent', 'landed', 'intent', 'rolled-back:production', 'ejected:production']);
  t.check('one production fault, found by splitting, is counted once: the breaker stays closed', !lab.kinds().includes('breaker-trip') && lab.records().filter((r) => r.kind === 'rolled-back').map((r) => Boolean(r.split)).join() === 'false,true');
  t.check('main moved once, to #1 alone', lab.remote(['rev-list', '--first-parent', '--count', `${before}..${lab.main()}`]) === '1' && !lab.has(lab.main(), 'fault.json'));
  invariants(t, lab);
});

test('T04', 'two members conflict: the later one is ejected with the paths; it lands after its author resolves', async (t, lab) => {
  lab.pr('fix: line one, first', { 'a.txt': 'ONE-first\ntwo\nthree\n' });
  lab.pr('fix: line one, second', { 'a.txt': 'ONE-second\ntwo\nthree\n' });
  lab.pr('feat: unrelated', file('unrelated'));
  await lab.drive();
  t.equal('the group goes on without the conflicting member', lab.validations(), ['1+3']);
  t.equal('#2 is open, labelled conflict', [lab.forge.state(2), lab.labels(2)], ['open', [LABEL.conflict]]);
  t.check('#2 is told the path and what it conflicts with', lab.comments(2).includes('`a.txt`') && lab.comments(2).includes('#1'), lab.comments(2));
  t.equal('the record names the path', lab.records().find((r) => r.kind === 'ejected').paths, ['a.txt']);
  invariants(t, lab);
  lab.mergeMain('change-2', { 'a.txt': 'ONE-both\ntwo\nthree\n' });
  lab.forge.pushed(2);
  lab.forge.relabel(2);
  await lab.drive();
  t.equal('resolved and labelled again, it lands', [lab.forge.state(2), lab.labels(2)], ['merged', [LABEL.landed]]);
  t.equal('main has the resolution', lab.read(lab.main(), 'a.txt'), 'ONE-both\ntwo\nthree');
  invariants(t, lab);
});

test('T05', 'a rename against an edit of the old path is a conflict, in either order', async (t, lab) => {
  lab.pr('refactor: rename a.txt', { 'a.txt': null, 'renamed.txt': 'one\ntwo\nthree\n' });
  lab.pr('fix: edit a.txt', { 'a.txt': 'one\ntwo\nTHREE\n' });
  await lab.drive();
  t.equal('the rename lands alone', lab.validations(), ['1']);
  t.equal('the edit is ejected as a conflict', [lab.forge.state(2), lab.labels(2)], ['open', [LABEL.conflict]]);
  t.check('the comment names the old path', lab.comments(2).includes('`a.txt`'), lab.comments(2));
  t.equal('the edit was not carried across the rename', lab.read(lab.main(), 'renamed.txt'), 'one\ntwo\nthree');
  invariants(t, lab);
  const other = await Lab.make(WORK, 'T05-reversed', { fault: FAULT });
  other.pr('fix: edit a.txt', { 'a.txt': 'one\ntwo\nTHREE\n' });
  other.pr('refactor: rename a.txt', { 'a.txt': null, 'renamed.txt': 'one\ntwo\nthree\n' });
  await other.drive();
  t.equal('reversed: the edit lands, the rename is ejected', [other.forge.state(1), other.labels(2)], ['merged', [LABEL.conflict]]);
  t.check('reversed: the comment names the old path', other.comments(2).includes('`a.txt`'), other.comments(2));
  invariants(t, other);
});

test('T06', 'main moved under the driver: halt, nothing deployed, nothing landed; cleared by a logged act', async (t, lab) => {
  lab.pr('feat: one', file('one'));
  lab.pr('feat: two', file('two'));
  lab.forge.hooks.onValidate = () => { lab.forge.hooks.onValidate = null; lab.outside({ 'outside.txt': 'not through the queue\n' }); };
  const result = await lab.drive();
  t.equal('the run halts and says why', [result.state, result.reason], ['halted', 'main-moved']);
  t.equal('production was never touched', lab.deploys(), []);
  t.equal('both stay queued and open', [1, 2].map((n) => [lab.forge.state(n), lab.labels(n)]), [['open', ['queue']], ['open', ['queue']]]);
  t.check('nothing landed', !lab.kinds().includes('landed'));
  invariants(t, lab, { halted: 'main-moved', outside: true });
  await lab.drive();
  t.equal('a halted queue admits nothing', lab.validations().length, 1);
  // The owner's repair: deploy main as it is, verify it, then clear with a reason.
  lab.forge.production.serving = lab.main();
  await lab.driver().clear('outside.txt reviewed and deployed by hand', 'owner');
  const cleared = lab.records().at(-1);
  t.equal('the clear is a record with its reason, its actor and the halt it lifts', [cleared.kind, cleared.reason, cleared.actor, cleared.halted_for], ['clear', 'outside.txt reviewed and deployed by hand', 'owner', 'main-moved']);
  await lab.drive();
  t.equal('after the clear, both land on the new main', [1, 2].map((n) => lab.forge.state(n)), ['merged', 'merged']);
  t.check('main keeps what was pushed outside', lab.has(lab.main(), 'outside.txt'));
  invariants(t, lab);
});

test('T07', 'a member\'s branch moves after validation: production rolled back, it is taken out, the rest land', async (t, lab) => {
  lab.pr('feat: one', file('one'));
  lab.pr('feat: two', file('two'));
  lab.pr('feat: three', file('three'));
  let pushed;
  lab.forge.hooks.onDeploy = ({ mode }) => {
    if (mode !== 'group' || pushed) return;
    pushed = lab.push('change-2', file('two-more'));
    lab.forge.pushed(2);
  };
  await lab.drive();
  t.equal('validated with it, then without it', lab.validations(), ['1+2+3', '1+3']);
  t.equal('production: served the stale group, rolled back, served the rebuilt one', lab.deploys(), ['group:ok', 'rollback:ok', 'group:ok']);
  t.equal('#1 and #3 are merged', [1, 3].map((n) => lab.forge.state(n)), ['merged', 'merged']);
  t.equal('#2 is open, out of the queue, with no outcome label', [lab.forge.state(2), lab.labels(2)], ['open', []]);
  t.check('#2 is told its branch moved', lab.comments(2).includes('the branch moved'), lab.comments(2));
  t.check('nothing of #2 is on main, old head or new', !lab.has(lab.main(), 'files/two.txt') && !lab.has(lab.main(), 'files/two-more.txt'));
  t.check('#2\'s branch is the commit its author pushed', lab.ref('refs/heads/change-2') === pushed);
  t.equal('the log', lab.kinds(), ['clear', 'intent', 'ejected:head-moved', 'rolled-back:member-changed', 'intent', 'landed']);
  invariants(t, lab);
});

test('T08', 'a change that fails once on staging passes its retry and lands', async (t, lab) => {
  lab.pr('feat: flaky once', { ...file('flaky'), 'plant/flaky-a': '1\n' });
  await lab.drive();
  t.equal('validated twice alone', lab.validations(), ['1', '1']);
  t.equal('it is merged', [lab.forge.state(1), lab.labels(1)], ['merged', [LABEL.landed]]);
  t.equal('the log has the retry, and the landing says it came after one', lab.kinds(), ['clear', 'retry', 'intent', 'landed']);
  t.equal('after_retry is recorded', lab.records().at(-1).after_retry, true);
  invariants(t, lab);
});

test('T09', 'a change that fails its retry too is ejected with the stage; it is never tried a third time', async (t, lab) => {
  lab.pr('feat: always broken', { ...file('broken'), 'fault.json': '{"fault": "js-error"}\n' });
  lab.pr('feat: fails twice, would pass a third time', { ...file('twice'), 'plant/flaky-b': '2\n' });
  await lab.drive({ env: { GROUP_MAX: '1' } });
  t.equal('each is validated exactly twice', lab.validations(), ['1', '1', '2', '2']);
  t.equal('both are ejected', [1, 2].map((n) => [lab.forge.state(n), lab.labels(n)]), [['open', [LABEL.ejected]], ['open', [LABEL.ejected]]]);
  t.check('the comment names the stage and the retry', lab.comments(1).includes('failed at `e2e`') && lab.comments(1).includes('failed again on its one retry'), lab.comments(1));
  t.equal('one retry record each', lab.kinds().filter((k) => k === 'retry').length, 2);
  t.equal('production was never touched', lab.deploys(), []);
  invariants(t, lab);
});

test('T10', 'halt: set, honoured before admitting and again before landing, cleared only with a reason', async (t, lab) => {
  lab.pr('feat: one', file('one'));
  await lab.driver({ fault: '' }).halt('planted', 'set by the test').catch(() => {});
  const first = await lab.drive();
  t.equal('halted: the run says so', [first.state, first.reason], ['halted', 'planted']);
  t.equal('halted: nothing is validated', lab.validations(), []);
  t.equal('halted: the pull request is untouched', [lab.forge.state(1), lab.labels(1)], ['open', ['queue']]);
  invariants(t, lab, { halted: 'planted' });
  let refused = '';
  await lab.driver().clear('  ', 'owner').catch((error) => { refused = error.message; });
  t.check('a clear without a reason is refused', refused.includes('reason') && lab.ref(REFS.halt) !== null, refused);
  lab.forge.production.serving = 'something-else';
  refused = '';
  await lab.driver().clear('looks fine', 'owner').catch((error) => { refused = error.message; });
  t.check('a clear while production does not serve main is refused', refused.includes('not cleared') && lab.ref(REFS.halt) !== null, refused);
  lab.forge.production.serving = lab.tag();
  await lab.driver().clear('planted halt removed', 'owner');
  t.check('cleared: the halt ref is gone and the log says who and why', lab.ref(REFS.halt) === null && lab.records().at(-1).reason === 'planted halt removed');
  // Now a halt that arrives while a group is in production.
  lab.forge.hooks.onDeploy = async ({ mode }) => {
    if (mode !== 'group') return;
    lab.forge.hooks.onDeploy = null;
    await lab.driver({ fault: '' }).halt('planted-late', 'set while the group was in production').catch(() => {});
  };
  const second = await lab.drive();
  t.equal('a halt set during the deploy stops the landing', [second.state, second.reason], ['halted', 'planted-late']);
  t.equal('production was put back', lab.deploys(), ['group:ok', 'rollback:ok']);
  t.equal('nothing landed', [lab.forge.state(1), lab.labels(1)], ['open', ['queue']]);
  invariants(t, lab, { halted: 'planted-late' });
  await lab.driver().clear('second planted halt removed', 'owner');
  await lab.drive();
  t.equal('after the clear it lands', lab.forge.state(1), 'merged');
  invariants(t, lab);
});

test('T11', 'what landed is compared with what was validated: a difference halts; so does a staging run on another commit', async (t, lab) => {
  lab.pr('feat: one', file('one'));
  const result = await lab.drive({ hooks: { afterLand: () => lab.outside({ 'outside.txt': 'pushed right after the landing\n' }) } });
  t.equal('main is not the validated tree: halt', [result.state, result.reason], ['halted', 'tree-check']);
  t.check('the halt names both trees', /validated tree [0-9a-f]{40}/.test(lab.records().at(-1).detail), lab.records().at(-1).detail);
  invariants(t, lab, { halted: 'tree-check', outside: true });
  const other = await Lab.make(WORK, 'T11-other-commit', { fault: FAULT });
  other.pr('feat: one', file('one'));
  const validate = other.forge.validate.bind(other.forge);
  other.forge.validate = async (request) => ({ ...(await validate(request)), sha: other.main(), tree: other.tree(other.main()) });
  const mismatch = await other.drive();
  t.equal('staging validated another commit: halt before production', [mismatch.state, mismatch.reason, other.deploys()], ['halted', 'validation-mismatch', []]);
  t.equal('nothing landed', other.forge.state(1), 'open');
  invariants(t, other, { halted: 'validation-mismatch' });
});

test('T12', 'circuit breaker: a planted burst trips it, groups drop to one and tiers rise, a logged clear restores them', async (t, lab) => {
  const env = { BREAKER_THRESHOLD: '2', BREAKER_WINDOW: '10' };
  // Three changes that fail on every run, each in its own file so that they do not conflict with each other.
  for (const name of ['x', 'y', 'z']) lab.pr(`feat: always broken (${name})`, { ...file(name), [`plant/flaky-${name}`]: '99\n' });
  await lab.drive({ env });
  t.equal('the burst: three real failures ejected', lab.kinds().filter((k) => k === 'ejected:failed').length, 3);
  t.check('tripped by the burst, with the count in the log', lab.records().some((r) => r.kind === 'breaker-trip' && r.count === 3 && r.threshold === 2));
  const seen = lab.validations().length;
  for (const n of [4, 5, 6]) lab.pr(`feat: clean ${n}`, file(`clean${n}`));
  lab.pr('docs: low risk, nobody approved', file('docs'), { approvals: 0 });
  await lab.drive({ env });
  t.equal('tripped once, not again on every run', lab.kinds().filter((k) => k === 'breaker-trip').length, 1);
  t.equal('tripped: one change at a time', lab.validations().slice(seen), ['4', '5', '6']);
  t.check('tripped: the risk rule is asked with the floor raised', lab.forge.calls.risk.filter((c) => c.number >= 4).every((c) => c.raise === 1) && lab.forge.calls.risk.some((c) => c.number === 7));
  t.equal('tripped: a change nobody approved is asked for a person', [lab.labels(7), lab.comments(7).includes('risk: FAIL, 1 more person must approve')], [[LABEL.ejected], true]);
  invariants(t, lab);
  let refused = '';
  await lab.driver().clearBreaker('', 'owner').catch((error) => { refused = error.message; });
  t.check('a clear without a reason is refused', refused.includes('reason'));
  await lab.driver().clearBreaker('burst understood: three planted faults', 'owner');
  const after = lab.validations().length;
  for (const n of [8, 9, 10, 11]) lab.pr(`feat: clean ${n}`, file(`clean${n}`));
  lab.forge.relabel(7);
  await lab.drive({ env });
  t.equal('cleared: groups of four again, and the unapproved low-risk change is admitted', lab.validations().slice(after), ['8+9+10+11', '7']);
  t.equal('the log has the trip and the clear', lab.kinds().filter((k) => k.startsWith('breaker')), ['breaker-trip', 'breaker-clear']);
  invariants(t, lab);
});

test('T13', 'a crash between main and the tag, and a crash during the deploy: the next run finishes or undoes it', async (t, lab) => {
  lab.pr('feat: one', file('one'));
  const before = lab.tag();
  let crashed = '';
  await lab.drive({ env: { QUEUE_ATOMIC: '0' }, hooks: { afterMainPush: () => { throw new Error('planted crash'); } } }).catch((error) => { crashed = error.message; });
  t.equal('the run died where planted', crashed, 'planted crash');
  t.check('what the crash leaves: main moved, the tag did not, the log ends with the intent', lab.main() !== before && lab.tag() === before && lab.kinds().at(-1) === 'intent');
  await lab.drive();
  t.check('the next run moves the tag to main', lab.tag() === lab.main());
  const record = lab.records().at(-1);
  t.equal('and writes the landing, marked recovered', [record.kind, record.recovered, record.main], ['landed', true, lab.main()]);
  t.equal('the pull request is told', [lab.forge.state(1), lab.labels(1)], ['merged', [LABEL.landed]]);
  t.equal('production was deployed once and not again', lab.deploys(), ['group:ok']);
  invariants(t, lab);
  lab.pr('feat: two', file('two'));
  lab.forge.hooks.onDeploy = ({ sha }) => { lab.forge.hooks.onDeploy = null; lab.forge.production.serving = sha; throw new Error('planted crash in the deploy'); };
  crashed = '';
  await lab.drive().catch((error) => { crashed = error.message; });
  t.check('the second run died with the group in production and main unmoved', crashed === 'planted crash in the deploy' && lab.forge.production.serving !== lab.tag() && lab.kinds().at(-1) === 'intent');
  await lab.drive();
  t.equal('the next run rolls production back, records it, then lands the change properly', lab.kinds().slice(-3), ['rolled-back:recovered', 'intent', 'landed']);
  t.equal('#2 is merged', lab.forge.state(2), 'merged');
  invariants(t, lab);
});

test('T14', 'two drivers race: one lands, the other moves no ref, puts production back and halts', async (t, lab) => {
  lab.pr('feat: one', file('one'));
  lab.pr('feat: two', file('two'));
  let second;
  const result = await lab.drive({ hooks: { beforeLand: async () => { second = await lab.drive(); } } });
  t.equal('the driver that started later lands', second.state, 'idle');
  t.equal('the first finds its lease stale and halts', [result.state, result.reason], ['halted', 'race']);
  t.equal('exactly one landing in the log, of both', lab.records().filter((r) => r.kind === 'landed').map((r) => r.prs.map((p) => p.number)), [[1, 2]]);
  t.equal('both are merged once', [1, 2].map((n) => [lab.forge.state(n), lab.labels(n)]), [['merged', [LABEL.landed]], ['merged', [LABEL.landed]]]);
  t.check('the halt quotes the refusal', /stale info|atomic push failed|rejected/.test(lab.records().at(-1).detail), lab.records().at(-1).detail);
  invariants(t, lab, { halted: 'race' });
});

test('T15', 'order is the time `queue` was added; a revert labelled queue:first goes first; the label alone does not', async (t, lab) => {
  lab.pr('feat: one', file('one'));
  lab.pr('feat: two', file('two'));
  lab.pr('revert: undo something', file('revert'), { labels: ['queue', LABEL.first] });
  lab.pr('feat: wants to jump the line', file('jump'), { labels: ['queue', LABEL.first] });
  lab.forge.relabel(1);   // #1 loses its place: its label is now the newest
  await lab.drive({ env: { GROUP_MAX: '1' } });
  t.equal('revert first, then by label time', lab.validations(), ['3', '2', '4', '1']);
  invariants(t, lab);
});

test('T16', 'checks: pending waits its turn, failing is ejected, a draft is passed over; no event is needed to admit', async (t, lab) => {
  lab.pr('feat: checks still running', file('pending'), { checks: { gate: 'pending', selftest: 'success' } });
  lab.pr('feat: gate is red', file('red'), { checks: { gate: 'failure', selftest: 'success' } });
  lab.pr('feat: draft', file('draft'), { draft: true });
  lab.pr('feat: a required check never ran', file('missing'), { checks: { gate: 'success' } });
  lab.pr('feat: another check is red', file('extra'), { checks: { gate: 'success', selftest: 'success', static: 'failure' } });
  lab.pr('feat: green', file('green'), { checks: { gate: 'success', selftest: 'success', static: 'success', risk: 'failure', 'queue-kick': 'pending' } });
  await lab.drive();
  t.equal('only the green one is validated; advice and the kick job are not verdicts', lab.validations(), ['6']);
  t.equal('pending, draft and missing stay queued, untouched', [1, 3, 4].map((n) => [lab.labels(n), lab.comments(n)]), [[['queue'], ''], [['queue'], ''], [['queue'], '']]);
  t.check('red gate: ejected, told which check', same(lab.labels(2), [LABEL.ejected]) && lab.comments(2).includes('`gate` is not green'), lab.comments(2));
  t.check('any red check: ejected, told which check', same(lab.labels(5), [LABEL.ejected]) && lab.comments(5).includes('`static` is not green'), lab.comments(5));
  invariants(t, lab);
  // The check finishes. Nothing tells the queue; the next scheduled run reads the state and admits it.
  lab.forge.prs.get(1).checks[lab.forge.prs.get(1).head].gate = 'success';
  await lab.drive();
  t.equal('a later run with no event admits it', [lab.validations().at(-1), lab.forge.state(1)], ['1', 'merged']);
  invariants(t, lab);
});

test('T17', 'a change to the pipeline\'s own files is never admitted: the owner lands it', async (t, lab) => {
  lab.pr('ci: change a workflow', { '.github/workflows/ci.yml': 'name: ci\n' });
  lab.pr('feat: ordinary', file('ordinary'));
  await lab.drive();
  t.equal('only the ordinary change is validated', lab.validations(), ['2']);
  t.equal('the workflow change is labelled for the owner', [lab.forge.state(1), lab.labels(1)], ['open', [LABEL.needsOwner]]);
  t.check('and told which paths', lab.comments(1).includes('`.github/workflows/ci.yml`'), lab.comments(1));
  invariants(t, lab);
});

test('T18', 'the risk rule is run by the queue: too few approvals is refused with the rule\'s line, at admission and again before landing', async (t, lab) => {
  lab.pr('feat: medium risk, nobody approved', file('unapproved'), { tier: 1, approvals: 0 });
  lab.pr('feat: approved', file('approved'), { tier: 1, approvals: 1 });
  await lab.drive();
  t.equal('only the approved one is validated', lab.validations(), ['2']);
  t.check('the other is refused with the rule\'s own line', same(lab.labels(1), [LABEL.ejected]) && lab.comments(1).includes(`risk: FAIL, 1 more person must approve commit ${lab.forge.prs.get(1).head.slice(0, 7)}`), lab.comments(1));
  invariants(t, lab);
  lab.forge.prs.get(1).approvals = 1;
  lab.forge.relabel(1);
  lab.pr('feat: approval withdrawn while in production', file('withdrawn'), { tier: 1, approvals: 1 });
  lab.forge.hooks.onDeploy = ({ mode }) => { if (mode === 'group') { lab.forge.hooks.onDeploy = null; lab.forge.prs.get(3).approvals = 0; } };
  await lab.drive();
  t.equal('approved now, #1 lands; #3 lost its approval after staging and does not', [lab.forge.state(1), lab.forge.state(3), lab.labels(3)], ['merged', 'open', [LABEL.ejected]]);
  t.equal('production was rolled back before the group was rebuilt without it', lab.deploys().slice(-3), ['group:ok', 'rollback:ok', 'group:ok']);
  invariants(t, lab);
  // An approval is of a commit. A push leaves the new head approved by nobody, whoever approved the old one.
  const pushed = lab.pr('feat: approved, then pushed to', file('pushed'), { tier: 1, approvals: 1 });
  lab.push(`change-${pushed}`, file('pushed-more'));
  lab.forge.pushed(pushed);
  lab.forge.relabel(pushed);
  const runs = lab.validations().length;
  await lab.drive();
  t.check('the new head is refused: the approval was of the old one', lab.validations().length === runs && same(lab.labels(pushed), [LABEL.ejected]) && lab.comments(pushed).includes(`risk: FAIL, 1 more person must approve commit ${lab.forge.prs.get(pushed).head.slice(0, 7)}`), lab.comments(pushed));
  lab.forge.approved(pushed);
  lab.forge.relabel(pushed);
  await lab.drive();
  t.equal('approved again on the new head, it lands', lab.forge.state(pushed), 'merged');
  invariants(t, lab);
});

test('T19', 'two changes that pass alone and fail together: the group is split and exactly one of the two is ejected', async (t, lab) => {
  lab.pr('feat: 3 KB of styles', { 'plant/weight-a': 'x\n' });
  lab.pr('feat: 3 KB of script', { 'plant/weight-b': 'x\n' });
  lab.pr('feat: unrelated', file('unrelated'));
  await lab.drive();
  t.equal('group, first half, each of the pair (the second on top of the first, twice), then the rest', lab.validations(), ['1+2+3', '1+2', '1', '2', '2', '3']);
  t.equal('#1 and #3 land; #2 is ejected', [1, 2, 3].map((n) => lab.forge.state(n)), ['merged', 'open', 'merged']);
  t.check('#2 is told the stage that only the combination fails', same(lab.labels(2), [LABEL.ejected]) && lab.comments(2).includes('failed at `budget`'), lab.comments(2));
  invariants(t, lab);
});

test('T20', 'the remote refuses the landing push: production is put back and the queue halts with the refusal text', async (t, lab) => {
  lab.pr('feat: one', file('one'));
  lab.forge.dropStatus = LANE.status;
  const before = lab.main();
  const result = await lab.drive();
  t.equal('halted: landing refused', [result.state, result.reason], ['halted', 'landing-refused']);
  t.check('the halt carries what the remote said', lab.records().at(-1).detail.includes(`Required status check "${LANE.status}" is expected`), lab.records().at(-1).detail);
  t.equal('main did not move and production is back', [lab.main(), lab.deploys()], [before, ['group:ok', 'rollback:ok']]);
  t.equal('the pull request is still queued', [lab.forge.state(1), lab.labels(1)], ['open', ['queue']]);
  t.equal('the group head is told it did not land', lab.forge.calls.status.filter((c) => c.context === LANE.status).map((c) => c.state), ['success', 'failure']);
  invariants(t, lab, { halted: 'landing-refused' });
  const direct = lab.change('direct', file('direct'));
  let pushRefused = '';
  try { lab.author(['push', 'origin', `${direct}:${REFS.branch}`]); } catch (error) { pushRefused = error.message; }
  t.check('and nobody can push main past the queue', pushRefused.includes('Required status check') && lab.main() === before, pushRefused);
});

test('T21', 'a rollback that does not verify halts the queue and keeps the group ref', async (t, lab) => {
  lab.pr('feat: wrong build in production', { ...file('wrong'), 'fault.json': '{"fault": "wrong-sha"}\n' });
  lab.forge.failRollback = true;
  const before = lab.main();
  const result = await lab.drive();
  t.equal('halted: rollback failed', [result.state, result.reason], ['halted', 'rollback-failed']);
  t.equal('main and the tag did not move', [lab.main(), lab.tag()], [before, before]);
  t.equal('the group ref is kept for whoever repairs production', lab.groupRefs().length, 1);
  t.equal('the change is not blamed yet', [lab.forge.state(1), lab.labels(1)], ['open', ['queue']]);
  invariants(t, lab, { halted: 'rollback-failed', servingUnknown: true });
  lab.forge.failRollback = false;
  lab.forge.production.serving = lab.tag();
  await lab.driver().clear('production redeployed by hand and verified', 'owner');
  await lab.drive();
  t.equal('after the repair the change is ejected in the ordinary way', [lab.labels(1), lab.kinds().at(-1)], [[LABEL.ejected], 'ejected:production']);
  invariants(t, lab);
});

test('T22', 'refusals: no baseline, and a deleted log, halt; MERGE_AFTER=staging; a bad setting', async (t, lab) => {
  const bare = new Lab(WORK, 'T22-bare', { fault: FAULT });   // an estate nobody has cleared yet
  bare.pr('feat: one', file('one'));
  const first = await bare.drive();
  t.equal('no baseline: halt, nothing assumed', [first.state, first.reason, bare.kinds(), bare.validations()], ['halted', 'no-baseline', ['halt:no-baseline'], []]);
  bare.outside({ 'outside.txt': 'landed before the queue was set up\n' });
  let refused = '';
  await bare.driver().clear('set up', 'owner').catch((error) => { refused = error.message; });
  t.check('a clear is refused until production serves main', refused.includes('not cleared'), refused);
  bare.forge.production.serving = bare.main();
  await bare.driver().clear('set up: main deployed by hand and verified', 'owner');
  t.check('the clear moves the production tag to main and is the baseline', bare.tag() === bare.main() && bare.records().at(-1).main === bare.main());
  await bare.drive();
  t.equal('then the queue works', bare.forge.state(1), 'merged');
  invariants(t, bare);
  // Someone deletes the log: the queue must not take that for a first run.
  lab.pr('feat: one', file('one'));
  lab.author(['push', '-q', 'origin', `:${REFS.log}`]);
  const after = await lab.drive();
  t.equal('a deleted log halts the queue', [after.state, after.reason, lab.validations()], ['halted', 'no-baseline', []]);
  refused = '';
  await lab.drive({ env: { MERGE_AFTER: 'staging' } }).catch((error) => { refused = error.message; });
  t.check('MERGE_AFTER=staging says plainly that it is not built', refused.includes('not built'), refused);
  for (const bad of [{ GROUP_MAX: '0' }, { GROUP_MAX: 'four' }, { MERGE_AFTER: 'never' }, { BREAKER_THRESHOLD: '-1' }]) {
    let threw = false;
    try { config(bad); } catch { threw = true; }
    t.check(`a bad setting is refused: ${JSON.stringify(bad)}`, threw);
  }
  t.equal('defaults', [config().groupMax, config().mergeAfter, config().protectedPaths], [4, 'production', ['.github/', 'queue/']]);
});

test('T23', 'a seeded plan of 12 changes (80% clean, 20% faulty) and a pair that fails together: every change ends where the plan predicts', async (t) => {
  // The first seed whose plan has both kinds of fault: one that only production shows, and one the pull request's own gate stops.
  const kinds = (seed) => new Set(plan({ seed, n: 12 }).map((change) => change.outcome));
  const seed = Array.from({ length: 200 }, (_, i) => i + 1).find((candidate) => { const k = kinds(candidate); return k.has('ejected:production') && k.has('ejected:checks'); });
  t.check('a seed with both kinds of fault exists', seed !== undefined);
  const outcome = await localScenario({ work: WORK, name: 'T23', seed, n: 12, pairs: 1, fault: FAULT });
  t.equal(`seed ${seed}: every change ended where predicted`, outcome.mismatches, []);
  t.equal('the plan exercises all four endings', [...new Set(outcome.predicted.map((p) => p.outcome))].sort(), ['ejected:checks', 'ejected:failed', 'ejected:production', 'landed']);
  invariants(t, outcome.lab);
});

test('T24', 'a branch that carries another open pull request is refused; so is one whose merge into the group changes the queue itself', async (t, lab) => {
  lab.pr('feat: the one underneath, not queued', file('under'), { labels: [] });
  lab.pr('feat: built on top of it', file('over'), { from: 'change-1' });
  // The last path a lane refuses: queue/ in the main lane. (The lab lane takes the queue's own code; T33.)
  const guarded = `${LANE.protectedPaths.at(-1)}driver.mjs`;
  lab.pr('feat: touches the queue', { [guarded]: '// changed\n' });
  lab.pr('feat: ordinary', file('ordinary'));
  await lab.drive();
  t.equal('only the ordinary change is validated', lab.validations(), ['4']);
  t.equal('the stacked one is refused and told which pull request it carries', [lab.labels(2), lab.comments(2).includes('contains commits of #1')], [[LABEL.ejected], true]);
  t.equal('the one underneath is not landed behind its back', [lab.forge.state(1), lab.labels(1)], ['open', []]);
  t.equal('a change to queue/ is for the owner', [lab.labels(3), lab.comments(3).includes(`\`${guarded}\``)], [[LABEL.needsOwner], true]);
  invariants(t, lab);
});

test('T25', 'a check is made required after a pull request was opened: its old green does not stand, and it is admitted once the check has run on it', async (t, lab) => {
  const before = lab.pr('feat: opened before the new gate', file('before'));   // gate and selftest green: all that was required then
  const after = lab.pr('feat: opened after it', file('after'), { checks: { gate: 'success', selftest: 'success', contract: 'success' } });
  const env = { REQUIRED_CHECKS: 'gate,selftest,contract' };
  await lab.drive({ env });
  t.equal('only the one the new gate has run on is validated', lab.validations(), [String(after)]);
  t.equal('the older one waits, untouched: not landed, not blamed', [lab.forge.state(before), lab.labels(before), lab.comments(before)], ['open', ['queue'], '']);
  invariants(t, lab);
  // The new gate runs on the older head and fails it: the gate decides, not the date the pull request was opened.
  lab.forge.reported(before, lab.forge.prs.get(before).head, { contract: 'failure' });
  await lab.drive({ env });
  t.check('evaluated and refused, told which check', same(lab.labels(before), [LABEL.ejected]) && lab.comments(before).includes('`contract` is not green'), lab.comments(before));
  // And passes it after a fix.
  lab.push(lab.forge.prs.get(before).ref, file('before-fixed'));
  lab.forge.pushed(before);
  lab.forge.relabel(before, { gate: 'success', selftest: 'success', contract: 'success' });
  await lab.drive({ env });
  t.equal('admitted once the gate has run green on its head', [lab.validations().at(-1), lab.forge.state(before)], [String(before), 'merged']);
  invariants(t, lab);
});

test('T26', 'a slow result for an older commit finishes after the newer commit\'s: it is not the verdict on the head', async (t, lab) => {
  const number = lab.pr('feat: pushed twice', file('first'), { checks: { gate: 'pending', selftest: 'success' } });
  const pr = lab.forge.prs.get(number);
  const older = pr.head;
  lab.push(pr.ref, file('second'));
  const newer = lab.forge.pushed(number, { gate: 'pending', selftest: 'pending' });
  lab.forge.relabel(number, { gate: 'pending', selftest: 'pending' });
  // The older commit's run finishes now, green, after the newer commit's runs began.
  lab.forge.reported(number, older, { gate: 'success', selftest: 'success' });
  await lab.drive();
  t.equal('nothing is validated on a result that is about another commit', lab.validations(), []);
  t.equal('the pull request waits for its head\'s own checks', [lab.forge.state(number), lab.labels(number), lab.comments(number)], ['open', ['queue'], '']);
  invariants(t, lab);
  // The newer commit's run fails. The older green, reported earlier or later, changes nothing.
  lab.forge.reported(number, newer, { gate: 'failure', selftest: 'success' });
  lab.forge.reported(number, older, { gate: 'success', selftest: 'success' });
  await lab.drive();
  t.check('ejected on its head\'s verdict', same(lab.labels(number), [LABEL.ejected]) && lab.comments(number).includes(newer.slice(0, 7)), lab.comments(number));
  t.equal('and never validated', lab.validations(), []);
  invariants(t, lab);
});

test('T27', 'GitHub\'s record of the staging run does not vouch for the commit (it was re-run): halt before production is touched', async (t, lab) => {
  lab.pr('feat: one', file('one'));
  lab.forge.unattested = ['run staging-1 is at attempt 2; the queue read attempt 1: it was re-run'];
  const result = await lab.drive();
  t.equal('the run halts and says why', [result.state, result.reason], ['halted', 'unattested']);
  t.equal('staging ran once', lab.validations(), ['1']);
  t.equal('production was never touched', lab.deploys(), []);
  t.check('nothing landed, and no intent to deploy was written', !lab.kinds().includes('landed') && !lab.kinds().includes('intent'), lab.kinds().join(' '));
  t.check('the halt names the run and what is wrong with it', /staging-1 does not vouch .* it was re-run/.test(lab.records().at(-1).detail), lab.records().at(-1).detail);
  t.equal('the change stays queued and open: nothing is blamed on it', [lab.forge.state(1), lab.labels(1), lab.comments(1)], ['open', ['queue'], '']);
  invariants(t, lab, { halted: 'unattested' });
});

test('T28', 'the group head carries a `queue` status the queue did not set: production is put back, nothing lands, halt', async (t, lab) => {
  lab.pr('feat: one', file('one'));
  const before = lab.main();
  // While production is being verified, something else marks the commit as passed by the queue.
  lab.forge.hooks.onDeploy = ({ sha, mode }) => { if (mode === 'group') { lab.forge.hooks.onDeploy = null; lab.forge.plantStatus(sha, LANE.status); } };
  const result = await lab.drive();
  t.equal('the run halts and says why', [result.state, result.reason], ['halted', 'foreign-status']);
  t.equal('production served the group, then went back', lab.deploys(), ['group:ok', 'rollback:ok']);
  t.equal('main did not move', lab.main(), before);
  t.check('nothing landed', !lab.kinds().includes('landed'), lab.kinds().join(' '));
  t.check('the queue never set its own status on that commit', !lab.forge.calls.status.some((call) => call.context === LANE.status && call.state === 'success'));
  t.equal('the change stays queued and open: nothing is blamed on it', [lab.forge.state(1), lab.labels(1)], ['open', ['queue']]);
  invariants(t, lab, { halted: 'foreign-status' });
});

test('T29', 'lanes: a run moves only its own lane\'s branch, tag and log, and deploys only to its own lane\'s production', async (t, lab) => {
  lab.pr('feat: one', file('one'));
  lab.pr('feat: two', file('two'));
  const before = lab.main();
  const result = await lab.drive();
  t.equal('the run ends idle', result.state, 'idle');
  t.equal('both land, on this lane\'s branch', [1, 2].map((n) => [lab.forge.state(n), lab.labels(n)]), [['merged', [LABEL.landed]], ['merged', [LABEL.landed]]]);
  t.check('this lane\'s branch and tag moved together', lab.main() !== before && lab.tag() === lab.main());
  t.equal('the landing is in this lane\'s log, and names the lane unless it is main', [lab.kinds(), lab.records().at(-1).lane], [['clear', 'intent', 'landed'], LANE.name === 'main' ? undefined : LANE.name]);
  t.equal('staging validated a group ref of this lane', lab.forge.calls.validate.map((call) => [call.lane, call.ref.startsWith(REFS.groupPrefix)]), [[LANE.name, true]]);
  t.equal('every deploy went to this lane\'s production', lab.forge.calls.deploy.map((call) => call.lane), [LANE.name]);
  t.equal('the only status set is this lane\'s, on the landed commit', lab.forge.calls.status.filter((call) => ![`gate`, `selftest`].includes(call.context)).map((call) => [call.context, call.sha]), [[LANE.status, lab.main()]]);
  t.check('the other lane\'s branch does not have the changes', !lab.has(lab.ref(OTHER.refs.branch), 'files/one.txt'));
  t.equal('the other lane\'s production serves what it served', lab.forge.productions[OTHER.name].serving, lab.otherRefs.serving);
  invariants(t, lab);
});

test('T30', 'lanes: a pull request belongs to the queue of its base branch; each lane\'s run takes its own and leaves the other\'s alone', async (t, lab) => {
  const mine = lab.pr('feat: for this lane', file('mine'));
  const theirs = lab.pr('feat: for the other lane', file('theirs'), { base: OTHER.branch });
  await lab.drive();
  t.equal('this lane validates only its own', lab.validations(), [String(mine)]);
  t.equal('its own lands', [lab.forge.state(mine), lab.labels(mine)], ['merged', [LABEL.landed]]);
  t.equal('the other lane\'s is untouched: open, still labelled, no comment', [lab.forge.state(theirs), lab.labels(theirs), lab.comments(theirs)], ['open', ['queue'], '']);
  t.check('nothing of it is on this lane\'s branch', !lab.has(lab.main(), 'files/theirs.txt'));
  invariants(t, lab);
  // The other lane's own run: its first baseline, then its queue.
  const own = lab.snapshot(LANE);
  await lab.driver({ lane: OTHER, fault: '' }).clear('test estate: the other lane is deployed and verified', 'owner');
  const result = await lab.driver({ lane: OTHER }).run();
  t.equal('the other lane\'s run ends idle', result.state, 'idle');
  t.equal('and lands its pull request on its own branch', [lab.forge.state(theirs), lab.labels(theirs), lab.has(lab.ref(OTHER.refs.branch), 'files/theirs.txt')], ['merged', [LABEL.landed], true]);
  t.equal('its log has its landing', lab.records(OTHER).map((r) => r.kind), ['clear', 'intent', 'landed']);
  t.check('it took nothing of this lane\'s', !lab.has(lab.ref(OTHER.refs.branch), 'files/mine.txt'));
  t.equal('and moved nothing of this lane\'s', lab.snapshot(LANE), own);
  t.equal('each lane deployed to its own production', lab.forge.calls.deploy.map((call) => call.lane), [LANE.name, OTHER.name]);
  lab.otherRefs = lab.snapshot(OTHER);   // the other lane moved on purpose; from here it must stay put again
  invariants(t, lab);
});

test('T31', 'lanes: a group ref is under its own lane\'s prefix; another lane\'s group ref is not this lane\'s to sweep', async (t, lab) => {
  // A group ref the other lane left behind: a run of that lane sweeps it, a run of this one must not.
  const stale = `${OTHER.refs.groupPrefix}${lab.main().slice(0, 12)}`;
  lab.author(['push', '-q', 'origin', `${lab.main()}:${stale}`]);
  lab.otherRefs = lab.snapshot(OTHER);
  lab.pr('feat: one', file('one'));
  let during = [];
  lab.forge.hooks.onValidate = () => { during = lab.groupRefs(); };
  const result = await lab.drive();
  t.equal('the run ends idle and the change lands', [result.state, lab.forge.state(1)], ['idle', 'merged']);
  t.equal('while staging ran there was one group ref, under this lane\'s prefix', during.map((name) => name.startsWith(REFS.groupPrefix)), [true]);
  t.equal('staging was asked to validate that ref', lab.forge.calls.validate.map((call) => call.ref), during);
  t.equal('the other lane\'s group ref is still there', lab.groupRefs(OTHER), [stale]);
  invariants(t, lab);
  // And the other lane's own run does sweep it.
  await lab.driver({ lane: OTHER, fault: '' }).clear('test estate: the other lane is deployed and verified', 'owner');
  await lab.driver({ lane: OTHER, fault: '' }).run();
  t.equal('the other lane\'s run sweeps its own stale group ref', lab.groupRefs(OTHER), []);
});

test('T32', 'reset: the lab lane takes main\'s tree again, as a validated and deployed commit that rewrites nothing; the main lane is never reset', async (t, lab) => {
  let refused = '';
  if (!LANE.resetsTo) {
    lab.pr('feat: one', file('one'));
    await lab.drive();
    const before = lab.snapshot(LANE);
    await lab.driver().reset('try it', 'owner').catch((error) => { refused = error.message; });
    t.check('a lane that follows no other branch is not reset', refused.includes('not reset'), refused);
    t.equal('and nothing moved', lab.snapshot(LANE), before);
    invariants(t, lab);
    return;
  }
  const SOURCE = laneNamed(LANE.resetsTo);
  const source = () => lab.ref(SOURCE.refs.branch);
  lab.pr('feat: one', file('one'));
  lab.pr('feat: two', file('two'));
  await lab.drive();
  t.equal('two changes are on the lane', [1, 2].map((n) => lab.forge.state(n)), ['merged', 'merged']);
  // Meanwhile the branch it follows moves on.
  lab.outside({ 'files/source.txt': 'landed on the branch the lane follows\n' }, 'feat: landed elsewhere', { lane: SOURCE });
  lab.forge.productions[SOURCE.name].serving = source();
  lab.otherRefs = lab.snapshot(OTHER);
  await lab.driver().reset('  ', 'owner').catch((error) => { refused = error.message; });
  t.check('a reset without a reason is refused', refused.includes('reason'), refused);
  const old = lab.main();
  const record = await lab.driver().reset('scenario finished', 'owner');
  t.equal('the reset is a record with its reason, its actor and the commit it followed', [record.kind, record.reason, record.actor, record.source, record.main], ['reset', 'scenario finished', 'owner', source(), lab.main()]);
  t.check('the lane holds the tree of the branch it follows', lab.tree(lab.main()) === lab.tree(source()) && !lab.has(lab.main(), 'files/one.txt') && lab.has(lab.main(), 'files/source.txt'));
  t.equal('nothing was rewritten: one commit, on top of the lane, with that branch as its second parent', lab.remote(['rev-list', '--parents', '-1', lab.main()]).split(' '), [lab.main(), old, source()]);
  t.check('the production tag moved with it', lab.tag() === lab.main());
  t.equal('it was validated on staging as a group of nobody, and deployed', [lab.validations().at(-1), lab.forge.calls.validate.at(-1).sha, lab.deploys().at(-1), lab.forge.calls.deploy.at(-1).sha], ['', lab.main(), 'group:ok', lab.main()]);
  t.equal('the log: the two landed, then the intent and the reset', lab.kinds().slice(-4), ['intent', 'landed', 'intent', 'reset']);
  t.equal('what landed before is still merged', [1, 2].map((n) => lab.forge.state(n)), ['merged', 'merged']);
  invariants(t, lab);
  const again = await lab.driver().reset('nothing to do', 'owner');
  t.equal('a second reset finds nothing to do and writes nothing', [again, lab.kinds().at(-1), lab.main()], [null, 'reset', record.main]);
  // After a reset the queue works from the new baseline.
  lab.pr('feat: three', file('three'));
  await lab.drive();
  t.equal('a change lands on the reset lane', [lab.forge.state(3), lab.has(lab.main(), 'files/three.txt')], ['merged', true]);
  invariants(t, lab);
  // A halted lane: the reset ends with branch, tag and production agreeing, so it lifts the halt and says which.
  await lab.driver({ fault: '' }).halt('planted', 'set by the test').catch(() => {});
  const lifted = await lab.driver().reset('start over', 'owner');
  t.equal('a reset lifts a halt and records which', [lab.ref(REFS.halt), lifted.halted_for, lab.tree(lab.main()) === lab.tree(source())], [null, 'planted', true]);
  invariants(t, lab);
  // A reset commit that fails on staging moves nothing.
  lab.pr('feat: four', file('four'));
  await lab.drive();
  lab.outside({ 'fault.json': '{"fault": "js-error"}\n' }, 'feat: broken where the lane follows', { lane: SOURCE });
  lab.otherRefs = lab.snapshot(OTHER);
  const held = lab.snapshot(LANE);
  refused = '';
  await lab.driver().reset('follow a broken branch', 'owner').catch((error) => { refused = error.message; });
  t.check('a reset to a tree that fails staging is refused, with the stage', refused.includes('failed on staging at e2e'), refused);
  t.equal('and nothing of the lane moved', lab.snapshot(LANE), held);
  invariants(t, lab);
  // A lane that has no branch yet: the reset creates it, at the commit it follows.
  const fresh = new Lab(WORK, 'T32-fresh', { fault: FAULT });
  fresh.author(['push', '-q', 'origin', `:${REFS.branch}`, `:${REFS.production}`], { FAKE_ADMIN_BYPASS: '1' });
  fresh.forge.production.serving = null;
  const idle = await fresh.drive();
  t.equal('a lane with no branch is not an error and not a halt: there is nothing to do', [idle.state, fresh.kinds()], ['absent', []]);
  const first = await fresh.driver().reset('create the lane', 'owner');
  t.equal('the first reset creates the branch and the tag at the commit it follows', [fresh.main(), fresh.tag(), first.old_main, fresh.kinds()], [fresh.ref(SOURCE.refs.branch), fresh.ref(SOURCE.refs.branch), null, ['intent', 'reset']]);
  fresh.pr('feat: first on the new lane', file('first'));
  await fresh.drive();
  t.equal('and the queue works on it', fresh.forge.state(1), 'merged');
  invariants(t, fresh);
});

test('T33', 'lanes: which of the pipeline\'s own files a lane lands: none in the main lane; the queue\'s code, but no workflow, in the lab lane', async (t, lab) => {
  lab.pr('feat: change the driver', { 'queue/driver.mjs': '// changed\n' });
  lab.pr('ci: change a workflow', { '.github/workflows/ci.yml': 'name: ci\n' });
  lab.pr('feat: ordinary', file('ordinary'));
  await lab.drive();
  const takesQueue = !LANE.protectedPaths.includes('queue/');
  t.equal('what staging validated', lab.validations(), [takesQueue ? '1+3' : '3']);
  t.equal('the change to queue/', [lab.forge.state(1), lab.labels(1)], takesQueue ? ['merged', [LABEL.landed]] : ['open', [LABEL.needsOwner]]);
  t.equal('a workflow change is for the owner in every lane', [lab.forge.state(2), lab.labels(2), lab.comments(2).includes('`.github/workflows/ci.yml`')], ['open', [LABEL.needsOwner], true]);
  invariants(t, lab);
});

test('T34', 'a branch cut from another open pull request is refused after that pull request has been pushed to; the one underneath lands first, under its own number', async (t, lab) => {
  const parent = lab.pr('feat: the one underneath, not queued', file('under'), { labels: [] });
  const cut = lab.forge.prs.get(parent).head;
  const child = lab.pr('feat: built on top of it', file('over'), { from: `change-${parent}` });
  // The one underneath gets one more commit after the other was cut from it. The commit the child
  // was cut from is now the head of no pull request.
  lab.push(`change-${parent}`, file('under-more'));
  lab.forge.pushed(parent, { gate: 'success', selftest: 'success' });
  const before = lab.main();
  await lab.drive();
  t.equal('nothing is validated', lab.validations(), []);
  t.equal('main has not moved', lab.main(), before);
  t.equal('the one on top is refused and told which pull request it carries', [lab.forge.state(child), lab.labels(child), lab.comments(child).includes(`#${parent}`)], ['open', [LABEL.ejected], true]);
  t.equal('the refusal is recorded against the one underneath', lab.records().filter((r) => r.kind === 'ejected').map((r) => [r.reason, r.prs.map((p) => p.number), r.against]), [['stacked', [child], `#${parent}`]]);
  t.equal('the one underneath is not landed behind its back: open, no label, no comment', [lab.forge.state(parent), lab.labels(parent), lab.comments(parent)], ['open', [], '']);
  t.check('none of its commits is on main', !lab.remote(['rev-list', lab.main()]).split('\n').includes(cut) && !lab.has(lab.main(), 'files/under.txt'));
  invariants(t, lab);
  // The one underneath is not stacked on what was cut from it: it lands first, as itself.
  lab.forge.relabel(parent);
  await lab.drive();
  t.equal('the one underneath is validated alone and lands', [lab.validations(), lab.forge.state(parent)], [[String(parent)], 'merged']);
  t.equal('its landing is its own record', lab.records().filter((r) => r.kind === 'landed').map((r) => r.prs.map((p) => p.number)), [[parent]]);
  invariants(t, lab);
  // What the one on top still carries has landed, so it is no longer stacked on anything.
  lab.forge.relabel(child);
  await lab.drive();
  t.equal('then the one on top lands', [lab.validations(), lab.forge.state(child), lab.labels(child)], [[String(parent), String(child)], 'merged', [LABEL.landed]]);
  invariants(t, lab);
});

test('T35', 'stacked is decided from commits: a parent that was amended, one that was closed, a base that is named, commits nobody had as a head, and commits that cannot be read', async (t, lab) => {
  const green = { gate: 'success', selftest: 'success' };
  const refused = (number, against) => [lab.forge.state(number), lab.labels(number), lab.comments(number).includes(`contains commits of #${against}`)];
  // 1. The parent is amended and force-pushed after the child was cut. No commit of the child is in the
  //    parent now; the child holds a head the parent had and replaced.
  const parent = lab.pr('feat: underneath, then amended', file('amended'), { labels: [] });
  const child = lab.pr('feat: on top of the first version', file('amended-over'), { from: `change-${parent}` });
  lab.amend(`change-${parent}`, file('amended-again'));
  lab.forge.pushed(parent, green);
  await lab.drive();
  t.equal('nothing is validated', lab.validations(), []);
  t.equal('the child is refused: it carries what the parent was', refused(child, parent), ['open', [LABEL.ejected], true]);
  invariants(t, lab);
  // 2. The parent is closed without merging. What the child carries is then no open pull request's: it is
  //    all in the child's own diff against main, so the child's checks, approvals and record cover it.
  lab.forge.prs.get(parent).closed = true;
  lab.forge.relabel(child);
  await lab.drive();
  t.equal('the child lands, with the parent\'s first version, under its own number', [lab.forge.state(child), lab.has(lab.main(), 'files/amended.txt'), lab.has(lab.main(), 'files/amended-again.txt'), lab.records().at(-1).prs.map((p) => p.number)], ['merged', true, false, [child]]);
  t.equal('the closed one stays closed and unlabelled', [lab.forge.state(parent), lab.labels(parent)], ['closed', []]);
  invariants(t, lab);
  // 3. A base that is named. The pull request on top was opened first and says what it is based on; the one
  //    underneath was opened later and has moved since. The one underneath is not stacked on the one on top.
  lab.change('under', file('named'));
  const top = lab.pr('feat: opened first, based on the branch underneath', file('named-over'), { from: 'under', base: 'under' });
  const under = ++lab.numbers;
  lab.forge.open({ number: under, title: 'feat: the branch underneath, opened later', ref: 'under' });
  lab.push('under', file('named-more'));
  lab.forge.pushed(under, green);
  await lab.drive();
  t.equal('the one underneath lands', [lab.validations().at(-1), lab.forge.state(under)], [String(under), 'merged']);
  t.equal('the one on top is not this lane\'s while its base is another branch: open, labelled, no word', [lab.forge.state(top), lab.labels(top), lab.comments(top)], ['open', ['queue'], '']);
  invariants(t, lab);
  lab.forge.prs.get(top).base = BRANCH;
  lab.forge.relabel(top);
  await lab.drive();
  t.equal('pointed at the lane\'s branch once its base has landed, it lands', [lab.validations().at(-1), lab.forge.state(top)], [String(top), 'merged']);
  invariants(t, lab);
  // 4. Two pull requests cut from a commit that was never the head of either. Neither holds the other and
  //    neither names the other: the shared commit is taken to be that of the one opened first.
  lab.change('shared', file('shared'));
  const elder = lab.pr('feat: opened first', file('elder'), { from: 'shared', labels: [] });
  const junior = lab.pr('feat: opened second', file('junior'), { from: 'shared' });
  const landings = lab.validations().length;
  await lab.drive();
  t.equal('the one opened second is refused', [lab.validations().length, ...refused(junior, elder)], [landings, 'open', [LABEL.ejected], true]);
  lab.forge.relabel(elder);
  await lab.drive();
  t.equal('the one opened first lands the shared commit', [lab.validations().at(-1), lab.forge.state(elder), lab.has(lab.main(), 'files/shared.txt')], [String(elder), 'merged', true]);
  lab.forge.relabel(junior);
  await lab.drive();
  t.equal('then the other lands', [lab.validations().at(-1), lab.forge.state(junior)], [String(junior), 'merged']);
  invariants(t, lab);
  // 5. Another open pull request's commits cannot be read (its branch is gone from the remote and this
  //    clone never had it). Whether the labelled one carries them cannot be said: it waits, unblamed.
  const unread = lab.pr('feat: its branch will go missing', file('unread'), { labels: [] });
  const waiting = lab.pr('feat: unrelated, labelled', file('waiting'));
  lab.remote(['update-ref', '-d', `refs/heads/change-${unread}`]);
  const tried = lab.validations().length;
  await lab.drive();
  t.equal('it is passed over: not validated, not ejected, not told off', [lab.validations().length, lab.forge.state(waiting), lab.labels(waiting), lab.comments(waiting)], [tried, 'open', ['queue'], '']);
  t.check('and the run says why', lab.lines.some((line) => line.includes(`#${waiting} passed over`) && line.includes('could not be read')), lab.lines.slice(-3).join(' | '));
  lab.remote(['update-ref', `refs/heads/change-${unread}`, lab.forge.prs.get(unread).head]);
  await lab.drive();
  t.equal('once they can be read, it lands', [lab.validations().at(-1), lab.forge.state(waiting)], [String(waiting), 'merged']);
  invariants(t, lab);
  // 6. Which one is underneath is read from the commits before the numbers. A pull request is opened for the
  //    lower part of an older one (split out of it): the older one holds the newer one's head, whole.
  lab.change('lower', file('lower'));
  const whole = lab.pr('feat: opened first, holds both parts', file('upper'), { from: 'lower' });
  const part = ++lab.numbers;
  lab.forge.open({ number: part, title: 'feat: the lower part, opened later', ref: 'lower' });
  await lab.drive();
  t.equal('the lower part lands, though it was opened later', [lab.validations().at(-1), lab.forge.state(part)], [String(part), 'merged']);
  t.equal('the older one, which holds it, is refused for that run', refused(whole, part), ['open', [LABEL.ejected], true]);
  lab.forge.relabel(whole);
  await lab.drive();
  t.equal('and lands after it', [lab.validations().at(-1), lab.forge.state(whole)], [String(whole), 'merged']);
  invariants(t, lab);
  // 7. The same, after the lower part was amended: the older one holds a head the newer one replaced, and
  //    shares an earlier commit with it. The amended one is underneath; the numbers do not get to say otherwise.
  lab.change('lower-two', file('lower-two-a'));
  lab.push('lower-two', file('lower-two-b'));
  const holder = lab.pr('feat: opened first, on the first version', file('upper-two'), { from: 'lower-two', labels: [] });
  const amended = ++lab.numbers;
  lab.forge.open({ number: amended, title: 'feat: the lower part, opened later and amended', ref: 'lower-two' });
  lab.amend('lower-two', file('lower-two-c'));
  lab.forge.pushed(amended, green);
  await lab.drive();
  t.equal('the amended lower part lands', [lab.validations().at(-1), lab.forge.state(amended)], [String(amended), 'merged']);
  t.equal('the one on its first version was not labelled and is untouched', [lab.forge.state(holder), lab.labels(holder), lab.comments(holder)], ['open', [], '']);
  invariants(t, lab);
  // 8. In a lane that follows another branch: a commit that has landed on the branch it follows, and is not
  //    yet on this lane's, is in every branch cut from there since. It is nobody's own, so two such pull
  //    requests are not stacked on each other for having it.
  if (LANE.resetsTo) {
    const SOURCE = laneNamed(LANE.resetsTo);
    lab.outside(file('followed'), 'feat: landed on the branch the lane follows', { lane: SOURCE });
    lab.otherRefs = lab.snapshot(OTHER);
    lab.author(['fetch', '-q', 'origin', '+refs/heads/*:refs/remotes/origin/*']);
    const older = lab.pr('feat: cut from the followed branch, not queued', file('followed-older'), { from: `origin/${SOURCE.branch}`, labels: [] });
    const newer = lab.pr('feat: cut from the followed branch, queued', file('followed-newer'), { from: `origin/${SOURCE.branch}` });
    await lab.drive();
    t.equal('the queued one lands, though it shares the followed branch\'s commit with an older open one', [lab.validations().at(-1), lab.forge.state(newer), lab.comments(newer).includes('contains commits of')], [String(newer), 'merged', false]);
    t.equal('the older one is untouched', [lab.forge.state(older), lab.labels(older), lab.comments(older)], ['open', [], '']);
    invariants(t, lab);
  }
});

// ---- the platform failing (queue/failure.mjs; docs/queue-model.md, section 13). Each case plants a failure
// that says nothing about any change, and names the state it must end in. In all of them: nothing is ejected.

const untouched = (lab, n) => [lab.forge.state(n), lab.labels(n), lab.comments(n)];
const QUEUED = ['open', ['queue'], ''];
const fired = (lab, op) => lab.forge.calls.infra.filter((call) => call.op === op).length;

test('T36', 'the forge answers 5xx: a read or a label is asked again, a comment is never posted twice, a landing nobody was told of is told by the next run; a forge that stays down ends the run and ejects nothing', async (t, lab) => {
  // 1. Calls fail and then answer. The run goes through, and the log has nothing to say about it.
  lab.pr('feat: one', file('one'));
  lab.forge.plant('queued', { times: 2 });
  lab.forge.plant('checks');
  lab.forge.plant('label');
  let result = await lab.drive();
  t.equal('1: the run ends idle', result.state, 'idle');
  t.equal('1: each planted failure fired, and each was asked again', [fired(lab, 'queued'), fired(lab, 'checks'), fired(lab, 'label')], [2, 1, 1]);
  t.equal('1: #1 landed and was told once', [lab.forge.state(1), lab.labels(1), lab.forge.prs.get(1).comments.length], ['merged', [LABEL.landed], 1]);
  t.equal('1: nothing in the log but the landing', lab.kinds(), ['clear', 'intent', 'landed']);
  invariants(t, lab);
  // 2. A comment is posted and the answer is a server error: it arrived, so it is not posted again.
  //    One that did not arrive is posted again, once.
  lab.pr('feat: red gate', file('two'), { checks: { gate: 'failure', selftest: 'success' } });
  lab.forge.plant('comment', { applied: true });
  await lab.drive();
  t.equal('2: a comment that arrived is not posted twice', [lab.labels(2), lab.forge.prs.get(2).comments.length], [[LABEL.ejected], 1]);
  lab.pr('feat: red gate too', file('three'), { checks: { gate: 'failure', selftest: 'success' } });
  lab.forge.plant('comment');
  await lab.drive();
  t.equal('2: a comment that did not arrive is posted again, once', [lab.labels(3), lab.forge.prs.get(3).comments.length], [[LABEL.ejected], 1]);
  invariants(t, lab);
  // 3. The forge fails after the landing push. The landing is a fact: nothing is undone, and the next run tells the pull request.
  lab.pr('feat: four', file('four'));
  lab.forge.plant('comment', { times: 3 });
  result = await lab.drive();
  t.equal('3: it landed, and production was not rolled back for a comment', [result.state, lab.forge.state(4), lab.deploys().at(-1)], ['idle', 'merged', 'group:ok']);
  t.equal('3: it has not been told yet', [lab.labels(4), lab.forge.prs.get(4).comments.length], [['queue'], 0]);
  const note = lab.records().at(-1);
  t.equal('3: the log says the telling failed, and for whom', [note.kind, note.class, note.where, note.what, note.ended || false, note.prs.map((pr) => pr.number)], ['infra', 'infra', 'announce', 'forge-unavailable', false, [4]]);
  result = await lab.drive();
  t.equal('3: the next run tells it, once', [result.state, lab.labels(4), lab.forge.prs.get(4).comments.length], ['idle', [LABEL.landed], 1]);
  invariants(t, lab);
  //    The same when the comment arrived and the label did not: the next run adds the label and does not comment again.
  lab.pr('feat: four and a half', file('four-and-a-half'));
  lab.forge.plant('label', { times: 3 });
  await lab.drive();
  t.equal('3: commented, not labelled', [lab.forge.state(5), lab.labels(5), lab.forge.prs.get(5).comments.length], ['merged', ['queue'], 1]);
  await lab.drive();
  t.equal('3: the next run labels it and does not comment twice', [lab.labels(5), lab.forge.prs.get(5).comments.length], [[LABEL.landed], 1]);
  invariants(t, lab);
  // 4. The forge stays down: the run ends in a recorded state and nothing was done to anybody.
  lab.pr('feat: six', file('six'));
  const asked = fired(lab, 'queued');
  lab.forge.plant('queued', { times: 99 });
  result = await lab.drive();
  t.equal('4: the run ends for the platform, and says what failed', [result.state, result.reason], ['infra', 'forge-unavailable']);
  t.equal('4: asked once, and ASK_RETRIES times more', fired(lab, 'queued') - asked, 3);
  t.equal('4: #6 is where it was', untouched(lab, 6), QUEUED);
  const ended = lab.records().at(-1);
  t.equal('4: the record', [ended.kind, ended.class, ended.where, ended.what, ended.ended, ended.row], ['infra', 'infra', 'admission', 'forge-unavailable', true, 1]);
  invariants(t, lab);
  lab.forge.infra = [];
  result = await lab.drive();
  t.equal('4: when the forge answers again, it lands', [result.state, lab.forge.state(6)], ['idle', 'merged']);
  invariants(t, lab);
});

test('T37', 'a staging run ends with no verdict (its runner was lost): the group is validated again, not split and not charged; runs that keep ending so halt the queue for a person, with every change still queued', async (t, lab) => {
  for (const n of [1, 2, 3]) lab.pr(`feat: change ${n}`, file(`c${n}`));
  lab.forge.plant('validate', { what: 'runner-lost' });
  let result = await lab.drive();
  t.equal('once: the run ends idle', result.state, 'idle');
  t.equal('once: the same group is validated again, whole', lab.validations(), ['1+2+3', '1+2+3']);
  t.equal('once: the log notes it and has no split, retry or ejection', lab.kinds(), ['clear', 'infra', 'intent', 'landed']);
  const noted = lab.records()[1];
  t.equal('once: the note', [noted.class, noted.where, noted.what, noted.again, noted.prs.map((pr) => pr.number)], ['infra', 'staging', 'runner-lost', true, [1, 2, 3]]);
  t.equal('once: all three landed, told only that', [1, 2, 3].map((n) => [lab.forge.state(n), lab.labels(n), lab.forge.prs.get(n).comments.length]), [1, 2, 3].map(() => ['merged', [LABEL.landed], 1]));
  t.check('once: a landing after a platform failure is not marked as a retry of the change', !lab.records().at(-1).after_retry);
  invariants(t, lab);
  // It keeps happening. Each run tries once more (INFRA_RETRIES) and ends; nothing is split, nothing ejected.
  for (const n of [4, 5]) lab.pr(`feat: change ${n}`, file(`c${n}`));
  lab.forge.plant('validate', { what: 'runner-lost', times: 99 });
  const before = [lab.main(), lab.tag()];
  result = await lab.drive();
  t.equal('again: the run ends for the platform', [result.state, result.reason], ['infra', 'runner-lost']);
  t.equal('again: validated twice as one group, never split', lab.validations().slice(2), ['4+5', '4+5']);
  t.equal('again: #4 and #5 are where they were', [4, 5].map((n) => untouched(lab, n)), [QUEUED, QUEUED]);
  t.equal('again: nothing moved and nothing was deployed', [[lab.main(), lab.tag()], lab.deploys().length], [before, 1]);
  t.equal('again: the log: tried again, then ended', lab.records().slice(-2).map((r) => [r.kind, Boolean(r.again), Boolean(r.ended), r.row || 0]), [['infra', true, false, 0], ['infra', false, true, 1]]);
  invariants(t, lab);
  result = await lab.drive();
  t.equal('a second run in a row ends the same way', [result.state, lab.records().at(-1).row], ['infra', 2]);
  invariants(t, lab);
  result = await lab.drive();
  t.equal('the third run in a row (INFRA_LIMIT) halts the queue', [result.state, result.reason], ['halted', 'infra']);
  t.check('the halt names what failed and says nothing was ejected', /runner-lost/.test(lab.records().at(-1).detail) && /No change was ejected/.test(lab.records().at(-1).detail), lab.records().at(-1).detail);
  t.equal('still: #4 and #5 are where they were', [4, 5].map((n) => untouched(lab, n)), [QUEUED, QUEUED]);
  t.check('still: nothing was ever split, retried as a failure or ejected', !lab.kinds().some((kind) => /^(split|retry|ejected)/.test(kind)));
  invariants(t, lab, { halted: 'infra' });
  // The runners are back; a person clears; the changes land from where they stood.
  lab.forge.infra = [];
  await lab.driver().clear('the runners are back', 'owner');
  result = await lab.drive();
  t.equal('cleared: both land, as one group', [result.state, lab.validations().at(-1), [4, 5].map((n) => lab.forge.state(n))], ['idle', '4+5', ['merged', 'merged']]);
  invariants(t, lab);
});

test('T38', 'a status that never arrives: a staging run that never reports ends the run, is not started again in it, and blames nothing; a queued head whose check never reports keeps its place and its author is told once', async (t, lab) => {
  lab.pr('feat: one', file('one'));
  lab.forge.plant('validate', { what: 'run-timeout' });
  let result = await lab.drive();
  t.equal('the run ends for the platform', [result.state, result.reason], ['infra', 'run-timeout']);
  t.equal('staging was started once: a run that may still be going is not started again beside itself', lab.validations(), ['1']);
  t.equal('#1 is where it was', untouched(lab, 1), QUEUED);
  const ended = lab.records().at(-1);
  t.equal('the record', [ended.kind, ended.where, ended.what, ended.ended], ['infra', 'staging', 'run-timeout', true]);
  invariants(t, lab);
  result = await lab.drive();
  t.equal('the next run lands it', [result.state, lab.forge.state(1)], ['idle', 'merged']);
  invariants(t, lab);
  // A required check that never reports on a queued head. No run fails for it; the head waits.
  const n = lab.pr('feat: a required check never reports', file('two'), { checks: { gate: 'success' } });
  const at = 1700000000000;
  lab.forge.prs.get(n).queuedAt = at;
  const after = (minutes) => () => at + minutes * 60000;
  result = await lab.drive({ clock: after(30) });
  t.equal('30 minutes: passed over without a word, and the run is not a failed one', [result.state, untouched(lab, n)], ['idle', QUEUED]);
  t.check('30 minutes: the run says which check', lab.lines.some((line) => line.includes(`#${n} passed over`) && line.includes('selftest')), lab.lines.slice(-3).join(' | '));
  result = await lab.drive({ clock: after(121) });
  t.equal('past PENDING_MINUTES: still queued, and told', [result.state, lab.labels(n), lab.forge.prs.get(n).comments.length], ['idle', ['queue'], 1]);
  t.check('it is told which check, and that it keeps its place', lab.comments(n).includes('`selftest`') && lab.comments(n).includes('keeps its place'), lab.comments(n));
  const missing = lab.records().at(-1);
  t.equal('the log has it, as the platform\'s and not as the end of a run', [missing.kind, missing.class, missing.what, Boolean(missing.ended)], ['infra', 'infra', 'status-missing', false]);
  await lab.drive({ clock: after(500) });
  t.equal('it is told once for that head, not once a run', [lab.forge.prs.get(n).comments.length, lab.kinds().filter((kind) => kind === 'infra').length], [1, 2]);
  lab.forge.reported(n, lab.forge.prs.get(n).head, { selftest: 'success' });
  result = await lab.drive({ clock: after(501) });
  t.equal('the check reports: it is admitted and lands', [result.state, lab.forge.state(n)], ['idle', 'merged']);
  invariants(t, lab);
});

test('T39', 'a deploy half applied: reported and not served; served and not verified; served, and the rollback cannot be started. Nothing lands on a report alone, production is put back or the log says it is in doubt, and nothing is ejected', async (t, lab) => {
  const env = { INFRA_LIMIT: '9' };
  lab.pr('feat: one', file('one'));
  const before = lab.main();
  // 1. The deploy run is green and production still serves what it served.
  lab.forge.plant('deploy', { what: 'deploy-unconfirmed', mode: 'group' });
  let result = await lab.drive({ env });
  t.equal('1: the run ends for the platform', [result.state, result.reason], ['infra', 'deploy-unconfirmed']);
  t.equal('1: nothing landed on the run\'s report', [lab.main(), lab.tag(), lab.forge.state(1)], [before, before, 'open']);
  t.equal('1: production was put back by a rollback of its own, and serves the tag', [lab.deploys(), lab.forge.production.serving], [['group:ok', 'rollback:ok'], before]);
  t.equal('1: the log', lab.kinds(), ['clear', 'intent', 'rolled-back:infra', 'infra']);
  t.equal('1: #1 is where it was', untouched(lab, 1), QUEUED);
  invariants(t, lab);
  // 2. The other way: the run ended before verifying anything, with the commit already on production.
  lab.forge.plant('deploy', { what: 'deploy-incomplete', mode: 'group', served: true });
  result = await lab.drive({ env });
  t.equal('2: the run ends for the platform', [result.state, result.reason], ['infra', 'deploy-incomplete']);
  t.equal('2: production is back on the tag; nothing landed', [lab.forge.production.serving, lab.main(), lab.tag()], [before, before, before]);
  t.equal('2: the log', lab.kinds().slice(-3), ['intent', 'rolled-back:infra', 'infra']);
  t.equal('2: #1 is where it was; a deploy that never verified is not a production verdict', untouched(lab, 1), QUEUED);
  invariants(t, lab);
  // 3. The same, and the rollback cannot be started either. Nobody can say production is back, so nothing says it is.
  lab.forge.plant('deploy', { what: 'deploy-incomplete', mode: 'group', served: true });
  lab.forge.plant('deploy', { what: 'dispatch-refused', mode: 'rollback' });
  result = await lab.drive({ env });
  t.equal('3: the run ends for the platform, at the rollback', [result.state, result.reason, lab.records().at(-1).where], ['infra', 'dispatch-refused', 'rollback']);
  t.equal('3: nothing is recorded as rolled back that was not', lab.kinds().slice(-2), ['intent', 'infra']);
  t.equal('3: main and the tag did not move; #1 is where it was', [lab.main(), lab.tag(), untouched(lab, 1)], [before, before, QUEUED]);
  invariants(t, lab, { inDoubt: true });
  // 4. The next run reads the intent, puts production back, and then lands the change in the ordinary way.
  result = await lab.drive({ env });
  t.equal('4: recovered, then landed', [result.state, lab.kinds().slice(-3), lab.forge.state(1)], ['idle', ['rolled-back:recovered', 'intent', 'landed'], 'merged']);
  t.equal('4: told once, that it landed', [lab.labels(1), lab.forge.prs.get(1).comments.length], [[LABEL.landed], 1]);
  invariants(t, lab);
});

test('T40', 'a workflow cannot be started: staging is asked again a bounded number of times; a deploy that never started leaves production where it was; nothing is ejected', async (t, lab) => {
  lab.pr('feat: one', file('one'));
  lab.forge.plant('validate', { what: 'dispatch-refused' });
  let result = await lab.drive();
  t.equal('refused once: staging is asked again and the change lands', [result.state, lab.forge.state(1)], ['idle', 'merged']);
  t.equal('refused once: the refused start is no run; the second is the validation', lab.forge.calls.validate.map((call) => call.infra || (call.ok ? 'ok' : 'fail')), ['dispatch-refused', 'ok']);
  t.equal('refused once: the log', lab.kinds(), ['clear', 'infra', 'intent', 'landed']);
  invariants(t, lab);
  lab.pr('feat: two', file('two'));
  lab.forge.plant('validate', { what: 'dispatch-refused', times: 99 });
  result = await lab.drive();
  t.equal('refused every time: the run ends for the platform', [result.state, result.reason], ['infra', 'dispatch-refused']);
  t.equal('refused every time: asked once, and INFRA_RETRIES times more', lab.forge.calls.validate.slice(2).map((call) => call.infra), ['dispatch-refused', 'dispatch-refused']);
  t.equal('refused every time: #2 is where it was, and production was never touched', [untouched(lab, 2), lab.deploys().length], [QUEUED, 1]);
  invariants(t, lab);
  // The deploy cannot be started. Nothing was deployed; production is confirmed on the tag all the same.
  lab.forge.infra = [];
  lab.forge.plant('deploy', { what: 'dispatch-refused', mode: 'group' });
  const before = lab.main();
  result = await lab.drive();
  t.equal('the deploy is refused: the run ends for the platform', [result.state, result.reason, lab.records().at(-1).where], ['infra', 'dispatch-refused', 'production']);
  t.equal('the deploy is refused: production serves the tag, verified by a rollback; nothing landed', [lab.forge.production.serving, lab.main(), lab.deploys().slice(-2)], [before, before, ['group:fail', 'rollback:ok']]);
  t.equal('the deploy is refused: the log', lab.kinds().slice(-3), ['intent', 'rolled-back:infra', 'infra']);
  t.equal('the deploy is refused: #2 is where it was', untouched(lab, 2), QUEUED);
  invariants(t, lab);
  result = await lab.drive();
  t.equal('when workflows start again, it lands', [result.state, lab.forge.state(2)], ['idle', 'merged']);
  invariants(t, lab);
  // Two runs in a row ended for the platform, and then one landed. The landing ends the row: the next
  // platform failure is the first of a new one, not the third, and the queue does not halt for it.
  lab.pr('feat: three', file('three'));
  lab.forge.plant('validate', { what: 'dispatch-refused', times: 99 });
  result = await lab.drive();
  t.equal('a landing ends the row of platform failures', [result.state, lab.records().at(-1).row, lab.ref(REFS.halt)], ['infra', 1, null]);
  t.equal('#3 is where it was', untouched(lab, 3), QUEUED);
  invariants(t, lab);
});

test('T41', 'nobody can say what production serves: with no answer nothing is admitted, and no answer after a deploy never promotes it', async (t, lab) => {
  const env = { INFRA_LIMIT: '9' };
  lab.pr('feat: one', file('one'));
  const before = lab.main();
  lab.forge.plant('productionServing', { times: 99 });
  let result = await lab.drive({ env });
  t.equal('no answer before admitting: the run ends for the platform', [result.state, result.reason, lab.records().at(-1).where], ['infra', 'observation-unavailable', 'checkpoint']);
  t.equal('no answer before admitting: nothing was validated or deployed; #1 is where it was', [lab.validations(), lab.deploys(), untouched(lab, 1)], [[], [], QUEUED]);
  invariants(t, lab);
  // The three reads before the deploy answer; the one after it does not.
  lab.forge.infra = [];
  lab.forge.plant('productionServing', { after: 3 });
  result = await lab.drive({ env });
  t.equal('no answer after the deploy: the run ends for the platform', [result.state, result.reason, lab.records().at(-1).where], ['infra', 'observation-unavailable', 'production']);
  t.equal('no answer after the deploy: not landed; production put back and read back', [lab.main(), lab.tag(), lab.forge.production.serving, lab.deploys()], [before, before, before, ['group:ok', 'rollback:ok']]);
  t.equal('no answer after the deploy: the log', lab.kinds().slice(-3), ['intent', 'rolled-back:infra', 'infra']);
  t.equal('no answer after the deploy: #1 is where it was', untouched(lab, 1), QUEUED);
  invariants(t, lab);
  // Nor after the rollback: the rollback run's own verification is then what is known, and the record says rolled back.
  lab.forge.plant('productionServing', { after: 3, times: 2 });
  result = await lab.drive({ env });
  t.equal('no answer after the rollback either: still not landed, production on the tag', [result.state, lab.main(), lab.forge.production.serving, lab.kinds().slice(-3)], ['infra', before, before, ['intent', 'rolled-back:infra', 'infra']]);
  invariants(t, lab);
  result = await lab.drive({ env });
  t.equal('when production can be read again, it lands', [result.state, lab.forge.state(1)], ['idle', 'merged']);
  invariants(t, lab);
});

test('T42', 'the circuit breaker: only verdicts trip it (not the platform\'s failures, not ejections that are no gate\'s verdict); a halt and its clear leave it tripped; only its own logged clear restores groups', async (t, lab) => {
  const env = { BREAKER_THRESHOLD: '1', BREAKER_WINDOW: '10', INFRA_LIMIT: '9' };
  // 1. More platform failures than the threshold, and a rollback made for one.
  lab.pr('feat: one', file('one'));
  lab.forge.plant('validate', { what: 'runner-lost', times: 4 });
  await lab.drive({ env });
  await lab.drive({ env });
  lab.forge.plant('deploy', { what: 'deploy-incomplete', mode: 'group', served: true });
  await lab.drive({ env });
  t.equal('1: five platform records and a rollback for one', [lab.kinds().filter((kind) => kind === 'infra').length, lab.kinds().filter((kind) => kind === 'rolled-back:infra').length], [5, 1]);
  // And ejections that are not a failed gate: a red check on the head, and the risk rule.
  lab.pr('feat: red check', file('two'), { checks: { gate: 'failure', selftest: 'success' } });
  lab.pr('feat: nobody approved', file('three'), { approvals: 0, tier: 1 });
  for (const n of [4, 5]) lab.pr(`feat: clean ${n}`, file(`clean${n}`));
  await lab.drive({ env });
  t.equal('1: two ejections that are no gate\'s verdict', lab.kinds().filter((kind) => kind.startsWith('ejected')), ['ejected:checks', 'ejected:risk']);
  t.check('1: none of it trips the breaker', !lab.kinds().includes('breaker-trip'));
  t.equal('1: groups are still groups', lab.validations().at(-1), '1+4+5');
  invariants(t, lab);
  // 2. Verdicts do: two changes that fail their gate, alone, twice each.
  for (const name of ['x', 'y']) lab.pr(`feat: always broken (${name})`, { ...file(name), [`plant/flaky-${name}`]: '99\n' });
  await lab.drive({ env });
  for (const n of [8, 9]) lab.pr(`feat: clean ${n}`, file(`clean${n}`));
  let seen = lab.validations().length;
  await lab.drive({ env });
  t.equal('2: two failed gates trip it: one change at a time', [lab.kinds().filter((kind) => kind === 'breaker-trip').length, lab.validations().slice(seen)], [1, ['8', '9']]);
  invariants(t, lab);
  // 3. A halt, and the clear of that halt, are about the estate. The breaker stays as it was.
  lab.outside({ 'outside.txt': 'not through the queue\n' });
  let result = await lab.drive({ env });
  t.equal('3: main moved: halted', [result.state, result.reason], ['halted', 'main-moved']);
  lab.forge.production.serving = lab.main();
  await lab.driver().clear('outside.txt reviewed and deployed by hand', 'owner');
  for (const n of [10, 11]) lab.pr(`feat: clean ${n}`, file(`clean${n}`));
  seen = lab.validations().length;
  await lab.drive({ env });
  t.equal('3: after the halt is cleared the breaker is still tripped', lab.validations().slice(seen), ['10', '11']);
  t.check('3: and the other lane\'s log has no trip: a lane\'s breaker is its own', !lab.records(OTHER).some((r) => r.kind === 'breaker-trip'));
  invariants(t, lab);
  // 4. Its own clear, with a reason, in the log.
  await lab.driver().clearBreaker('two planted failures, understood', 'owner');
  for (const n of [12, 13]) lab.pr(`feat: clean ${n}`, file(`clean${n}`));
  seen = lab.validations().length;
  await lab.drive({ env });
  t.equal('4: cleared: groups again', lab.validations().slice(seen), ['12+13']);
  t.equal('4: the trip and the clear are both in the log, once each', lab.kinds().filter((kind) => kind.startsWith('breaker')), ['breaker-trip', 'breaker-clear']);
  invariants(t, lab);
});

// ---- a rollout judged on telemetry (queue/rollout.mjs; docs/rollout-model.md). The lab lane's mock production
// has two slots; the build goes in beside what is served, and is compared with it over the same minutes. Each
// case plants one thing and names the state it must end in. A lane whose production cannot hold two builds
// refuses the setting, and that is all these cases say about it.

const ROLL = { ROLLOUT: 'telemetry' };
const ops = (lab) => lab.forge.calls.rollout.map((call) => call.op);
const opsSince = (lab, from) => ops(lab).slice(from);
const rolled = (id, title, run) => test(id, title, async (t, lab) => {
  if (!LANE.rollout) {
    let refused = '';
    try { config(ROLL, LANE); } catch (error) { refused = error.message; }
    t.check(`the ${LANE.name} lane refuses a rollout: its production is one site, and cannot split traffic`, refused.includes('cannot hold two builds'), refused);
    lab.pr('feat: one', file('one'));
    await lab.drive();
    t.equal('and lands a change the way it always did: deployed whole, then asked what it serves', [lab.deploys(), ops(lab), lab.forge.state(1)], [['group:ok'], [], 'merged']);
    invariants(t, lab);
    return;
  }
  await run(t, lab, lab.forge.production);
});
const HELD = { halted: 'rollout-held' };
const lastRecord = (lab, kind) => [...lab.records()].reverse().find((r) => r.kind === kind);

rolled('T43', 'a rollout: the build goes in beside what is served, a marker names its commit, traffic moves in steps, and at each step it is compared with the stable slot over the same minutes; the platform\'s bad hour is not the candidate\'s', async (t, lab, production) => {
  lab.pr('feat: one', file('one'));
  const before = lab.main();
  let result = await lab.drive({ env: ROLL });
  t.equal('1: it lands', [result.state, lab.forge.state(1), lab.labels(1)], ['idle', 'merged', [LABEL.landed]]);
  t.equal('1: placed taking no traffic, verified, then 10% and 50%, each baked, verified again and judged, then promoted', ops(lab), ['candidate', 'probe', 'weight', 'bake', 'probe', 'telemetry', 'weight', 'bake', 'probe', 'telemetry', 'promote']);
  t.equal('1: the weights asked for', lab.forge.calls.rollout.filter((call) => call.op === 'weight').map((call) => call.to), [10, 50]);
  t.check('1: nothing was deployed whole: production got the build as a candidate and by promotion', lab.forge.calls.deploy.every((call) => call.rollout), JSON.stringify(lab.forge.calls.deploy));
  const landed = lastRecord(lab, 'landed');
  t.equal('1: the record carries the marker, and it names the commit that landed', [landed.rollout.marker.slot, landed.rollout.marker.sha], ['candidate', lab.main()]);
  t.equal('1: the window starts at the marker plus the warm-up', landed.rollout.window_since, landed.rollout.marker.at + 2);
  t.equal('1: each step passed', landed.rollout.steps.map((step) => [step.weight, step.outcome]), [[10, 'pass'], [50, 'pass']]);
  t.check('1: and each was a comparison: the stable slot had visits in the same window', landed.rollout.steps.every((step) => step.stable.visits > 0 && step.candidate.visits > 0), JSON.stringify(landed.rollout.steps));
  t.equal('1: production serves it, alone; the build that was stable is retired', [production.answer(), production.candidate, production.weight, production.retired], [lab.main(), null, 0, [before]]);
  invariants(t, lab);
  // 2. The platform has a bad hour: both slots answer more errors. A fixed threshold would blame the candidate.
  production.rig.incident = 0.1;
  lab.pr('feat: two, during an incident that is not its own', file('two'));
  result = await lab.drive({ env: ROLL });
  const during = lastRecord(lab, 'landed');
  t.equal('2: it lands all the same', [result.state, lab.forge.state(2)], ['idle', 'merged']);
  t.check('2: both slots were answering errors at about six times the usual rate, and the candidate was not worse than the stable slot', during.rollout.steps.every((step) => step.outcome === 'pass' && step.candidate.errors / step.candidate.visits > 0.1 && step.stable.errors / step.stable.visits > 0.1), JSON.stringify(during.rollout.steps));
  invariants(t, lab);
  // 3. Asked for on a forge whose production cannot hold two builds (GitHub's, as the workflows are): refused
  //    before anything moves. It does not fall back to verifying the old way.
  production.rig = {};
  lab.pr('feat: three', file('three'));
  const main = lab.main();
  const calls = [lab.validations().length, lab.forge.calls.deploy.length, ops(lab).length];
  lab.forge.rollsOut = () => false;
  let refused = '';
  await lab.drive({ env: ROLL }).catch((error) => { refused = error.message; });
  delete lab.forge.rollsOut;
  t.check('3: refused, in words', refused.includes('ROLLOUT=telemetry') && refused.includes('cannot hold two builds'), refused);
  t.equal('3: nothing was validated, deployed or placed, and nothing moved', [[lab.validations().length, lab.forge.calls.deploy.length, ops(lab).length], lab.main(), untouched(lab, 3)], [calls, main, QUEUED]);
  invariants(t, lab);
});

rolled('T44', 'the telemetry provider cannot be read: nothing is promoted and nothing is ejected; traffic goes back to the stable slot, the run ends for the platform, and the change is still queued', async (t, lab, production) => {
  lab.pr('feat: one', file('one'));
  const before = lab.main();
  lab.forge.plant('telemetry', { what: 'telemetry-unavailable' });
  let result = await lab.drive({ env: ROLL });
  t.equal('1: the run ends for the platform', [result.state, result.reason], ['infra', 'telemetry-unavailable']);
  t.check('1: never promoted', !ops(lab).includes('promote') && lab.main() === before && lab.tag() === before);
  t.equal('1: #1 is where it was', untouched(lab, 1), QUEUED);
  t.equal('1: the log', lab.kinds(), ['clear', 'intent', 'rolled-back:infra', 'infra']);
  t.equal('1: traffic went back the quick way, and production serves what it served', [lastRecord(lab, 'rolled-back').how, production.answer()], ['shift', before]);
  invariants(t, lab);
  // 2. It is readable at 10% and not at 50%: the candidate has half the traffic when the provider goes away.
  lab.forge.plant('telemetry', { what: 'telemetry-unavailable', after: 1 });
  let from = ops(lab).length;
  result = await lab.drive({ env: ROLL });
  t.equal('2: the run ends for the platform, with the first step judged and the second not', [result.state, result.reason, opsSince(lab, from).filter((op) => op === 'weight').length], ['infra', 'telemetry-unavailable', 2]);
  t.equal('2: nothing landed, nothing ejected, production on the stable slot', [lab.main(), untouched(lab, 1), production.answer()], [before, QUEUED, before]);
  invariants(t, lab);
  // 3. The provider is back: the same change, rolled out from the start.
  from = ops(lab).length;
  result = await lab.drive({ env: ROLL });
  t.equal('3: it lands', [result.state, lab.forge.state(1), opsSince(lab, from).at(-1)], ['idle', 'merged', 'promote']);
  invariants(t, lab);
});

rolled('T45', 'not enough to say: no visits recorded for the candidate, or too few. Missing data never promotes; the step is given its minutes again a bounded number of times, and then a person is asked. Nothing is ejected', async (t, lab, production) => {
  lab.pr('feat: one', file('one'));
  const before = lab.main();
  // 1. The provider answers, and has nothing for the candidate.
  production.rig.missing = 'candidate';
  let result = await lab.drive({ env: ROLL });
  t.equal('1: halted, held for a person', [result.state, result.reason], ['halted', 'rollout-held']);
  t.check('1: never promoted', !ops(lab).includes('promote') && lab.main() === before && lab.tag() === before);
  t.equal('1: the step was baked once and given its minutes again twice, and no more', ops(lab).filter((op) => op === 'bake').length, 3);
  t.equal('1: #1 is neither landed nor ejected: where it was', untouched(lab, 1), QUEUED);
  t.equal('1: the log', lab.kinds(), ['clear', 'intent', 'rolled-back:held', 'halt:rollout-held']);
  const held = lastRecord(lab, 'rolled-back');
  t.equal('1: the record says what was seen: inconclusive, no data, three times at 10%', held.rollout.steps.map((step) => [step.weight, step.outcome, step.reason, step.candidate.visits]), [[10, 'inconclusive', 'no-data', 0], [10, 'inconclusive', 'no-data', 0], [10, 'inconclusive', 'no-data', 0]]);
  t.check('1: the halt says so in words', lastRecord(lab, 'halt').detail.includes('no visits were recorded for candidate') && lastRecord(lab, 'halt').detail.includes('nothing was ejected'), lastRecord(lab, 'halt').detail);
  t.equal('1: traffic is back on the stable slot', production.answer(), before);
  invariants(t, lab, HELD);
  // 2. The pipeline that carries the telemetry is repaired; a person clears; the change is rolled out again.
  production.rig = {};
  await lab.driver({ env: ROLL }).clear('telemetry for the candidate slot is recorded again', 'owner');
  result = await lab.drive({ env: ROLL });
  t.equal('2: it lands', [result.state, lab.forge.state(1)], ['idle', 'merged']);
  invariants(t, lab);
  // 3. A quiet hour: a tenth of the visitors. Ten minutes at 10% is ninety visits after the warm-up; the step is
  //    given its minutes again until there are two hundred, which takes both of its extensions.
  production.rig.visits = 100;
  lab.pr('feat: two, in a quiet hour', file('two'));
  result = await lab.drive({ env: ROLL });
  t.equal('3: it lands', [result.state, lab.forge.state(2)], ['idle', 'merged']);
  t.equal('3: after its extensions: a wait needs data points, not only minutes', lastRecord(lab, 'landed').rollout.steps.map((step) => [step.weight, step.outcome, step.reason, step.candidate.visits]), [[10, 'inconclusive', 'below-minimum', 90], [10, 'inconclusive', 'below-minimum', 190], [10, 'pass', 'not-worse', 290], [50, 'pass', 'not-worse', 790]]);
  invariants(t, lab);
  // 4. Almost nobody visits. The extensions run out, and a person is asked.
  production.rig.visits = 10;
  lab.pr('feat: three, with nobody about', file('three'));
  const main = lab.main();
  result = await lab.drive({ env: ROLL });
  t.equal('4: halted, held for a person; nothing promoted, nothing ejected', [result.state, result.reason, lab.main(), untouched(lab, 3)], ['halted', 'rollout-held', main, QUEUED]);
  t.equal('4: for too few visits', lastRecord(lab, 'rolled-back').rollout.steps.map((step) => step.reason), ['below-minimum', 'below-minimum', 'below-minimum']);
  invariants(t, lab, HELD);
});

rolled('T46', 'the candidate\'s error rate is worse than the stable slot\'s over the same minutes: a verdict. Traffic goes back the quick way, as a step with its own record and duration, and the change is ejected without a retry; in a group, only the one that does it', async (t, lab, production) => {
  // Two production verdicts in one case would trip the circuit breaker, which is right and is T12's and T42's subject.
  const env = { ...ROLL, BREAKER_THRESHOLD: '9' };
  lab.pr('feat: answers one visit in five with an error', { ...file('bad'), 'plant/errors-1': '0.2\n' });
  const before = lab.main();
  let result = await lab.drive({ env });
  t.equal('1: the queue goes on', result.state, 'idle');
  t.equal('1: ejected as a production verdict, not retried', [lab.labels(1), lab.validations(), lab.kinds()], [[LABEL.ejected], ['1'], ['clear', 'intent', 'rolled-back:production', 'ejected:production']]);
  t.check('1: told what was seen', lab.comments(1).includes('its rollout was stopped') && lab.comments(1).includes('error rate is') && lab.comments(1).includes('over the same minutes'), lab.comments(1));
  t.equal('1: stopped at the first step: it never had more than a tenth of the traffic', ops(lab).filter((op) => op === 'weight').length, 1);
  const back = lastRecord(lab, 'rolled-back');
  t.equal('1: the rollback is a step of its own, with its own record: the quick way, one minute, and it does not restore data', [back.how, back.took_minutes, back.data, back.to, typeof back.deploy_run], ['shift', 1, 'not restored', before, 'string']);
  t.equal('1: and the record carries the verdict', [back.rollout.steps.at(-1).outcome, back.rollout.steps.at(-1).metric], ['fail', 'technical']);
  t.equal('1: production serves what it served', [production.answer(), lab.main(), lab.tag()], [before, before, before]);
  invariants(t, lab);
  // 2. In a group of two the rollout fails, the group is split, and each half is rolled out alone.
  lab.pr('feat: clean', file('clean'));
  lab.pr('feat: errors again', { ...file('bad2'), 'plant/errors-2': '0.2\n' });
  result = await lab.drive({ env });
  t.equal('2: the clean one lands, the other is ejected', [lab.forge.state(2), lab.labels(3), lab.validations().slice(1)], ['merged', [LABEL.ejected], ['2+3', '2', '3']]);
  t.equal('2: the log', lab.kinds().slice(4), ['intent', 'rolled-back:production', 'split', 'intent', 'landed', 'intent', 'rolled-back:production', 'ejected:production']);
  invariants(t, lab);
});

rolled('T47', 'only the business metric is worse (adoption requests per visit): held for a person. Traffic goes back, the queue halts, and the change is neither promoted nor ejected', async (t, lab, production) => {
  lab.pr('feat: half as many visitors ask to adopt', { ...file('dull'), 'plant/adoptions-1': '0.05\n' });
  const before = lab.main();
  let result = await lab.drive({ env: ROLL });
  t.equal('1: halted, held for a person', [result.state, result.reason], ['halted', 'rollout-held']);
  t.equal('1: neither promoted nor ejected', [lab.main(), lab.tag(), untouched(lab, 1)], [before, before, QUEUED]);
  t.equal('1: the log', lab.kinds(), ['clear', 'intent', 'rolled-back:held', 'halt:rollout-held']);
  const step = lastRecord(lab, 'rolled-back').rollout.steps.at(-1);
  t.equal('1: what was seen: the business metric, at the first step, with no extension (more minutes do not change what it is)', [step.outcome, step.metric, step.reason, lastRecord(lab, 'rolled-back').rollout.steps.length], ['fail', 'business', 'adoptions', 1]);
  t.check('1: its error rate was not worse', step.z.errors < 2, JSON.stringify(step.z));
  t.equal('1: traffic is back on the stable slot', production.answer(), before);
  invariants(t, lab, HELD);
  // 2. The person decides it stays out: the label comes off, then the clear. The queue goes on without it.
  await lab.forge.label(1, { remove: [LABEL.queue] });
  await lab.driver({ env: ROLL }).clear('adoption rate reviewed: the change stays out for now', 'owner');
  lab.pr('feat: clean', file('clean'));
  result = await lab.drive({ env: ROLL });
  t.equal('2: the next change lands; the held one is open, with no outcome label and no comment from the queue', [result.state, lab.forge.state(2), untouched(lab, 1)], ['idle', 'merged', ['open', [], '']]);
  t.check('2: a hold is not a verdict: it is not in the breaker\'s count', !lab.kinds().includes('breaker-trip'));
  invariants(t, lab);
});

rolled('T48', 'the deployment marker: with none for the candidate, or one that names another commit, there is nothing to judge. No traffic is moved, no telemetry is read, nothing is promoted and nothing is ejected', async (t, lab, production) => {
  lab.pr('feat: one', file('one'));
  const before = lab.main();
  production.rig.marker = 'missing';
  let result = await lab.drive({ env: ROLL });
  t.equal('1: no marker: the run ends for the platform', [result.state, result.reason], ['infra', 'marker-missing']);
  t.equal('1: the candidate was placed and then dropped; no weight, no telemetry, no promotion', ops(lab), ['candidate', 'abandon']);
  t.equal('1: #1 is where it was; nothing landed', [untouched(lab, 1), lab.main(), production.answer()], [QUEUED, before, before]);
  invariants(t, lab);
  production.rig.marker = 'other';
  let from = ops(lab).length;
  result = await lab.drive({ env: ROLL });
  t.equal('2: a marker for another commit: the run ends for the platform', [result.state, result.reason], ['infra', 'deploy-unconfirmed']);
  t.equal('2: the same: placed, dropped, nothing judged', opsSince(lab, from), ['candidate', 'abandon']);
  t.equal('2: #1 is where it was; nothing landed', [untouched(lab, 1), lab.main(), production.answer()], [QUEUED, before, before]);
  invariants(t, lab);
  production.rig = {};
  from = ops(lab).length;
  result = await lab.drive({ env: ROLL });
  t.equal('3: with a marker that names it, it lands', [result.state, lab.forge.state(1), opsSince(lab, from).at(-1)], ['idle', 'merged', 'promote']);
  invariants(t, lab);
});

rolled('T49', 'verification traffic is labelled where it is sent and reported apart, so the candidate is not judged on the pipeline\'s own probes; with the label lost, the same clean change is held', async (t, lab, production) => {
  lab.pr('feat: one', file('one'));
  let result = await lab.drive({ env: ROLL });
  const steps = lastRecord(lab, 'landed').rollout.steps;
  t.equal('1: labelled: it lands', [result.state, lab.forge.state(1)], ['idle', 'merged']);
  t.check('1: the provider reported the probes apart from visitors', steps.every((step) => step.candidate.synthetic_visits > 0), JSON.stringify(steps));
  t.check('1: every verification was sent with its label', lab.forge.calls.rollout.filter((call) => call.op === 'probe').every((call) => call.labelled));
  // 2. The header is dropped somewhere between the probe and the provider. Nothing about the change differs.
  production.rig.dropLabel = true;
  lab.pr('feat: two, as clean as one', file('two'));
  const before = lab.main();
  result = await lab.drive({ env: ROLL });
  const seen = lastRecord(lab, 'rolled-back').rollout.steps.at(-1);
  t.equal('2: unlabelled: the same kind of change is held, on the business metric', [result.state, result.reason, seen.metric, seen.reason], ['halted', 'rollout-held', 'business', 'adoptions']);
  t.check('2: because the probes were counted as visitors who never adopt', seen.candidate.synthetic_visits === 0 && seen.candidate.visits > steps[0].candidate.visits, JSON.stringify(seen));
  t.equal('2: nothing promoted, nothing ejected', [lab.main(), untouched(lab, 2)], [before, QUEUED]);
  invariants(t, lab, HELD);
});

rolled('T50', 'the rollback is a step that can fail, and there are two ways back: if it cannot be carried out production is in doubt and the log says so, and the next run puts it back; once the candidate was promoted the quick way is gone and the way back is a deployment', async (t, lab, production) => {
  const env = { ...ROLL, INFRA_LIMIT: '9' };
  lab.pr('feat: answers one visit in five with an error', { ...file('bad'), 'plant/errors-1': '0.2\n' });
  const before = lab.main();
  // 1. The verdict is in, and the traffic cannot be moved back.
  lab.forge.plant('abandon', { what: 'dispatch-refused' });
  let result = await lab.drive({ env });
  t.equal('1: the run ends for the platform, at the rollback', [result.state, result.reason, lab.records().at(-1).where], ['infra', 'dispatch-refused', 'rollback']);
  t.equal('1: nothing is recorded as rolled back that was not, and no verdict is recorded either', lab.kinds(), ['clear', 'intent', 'infra']);
  t.check('1: production is in doubt: the candidate still has a tenth of the traffic', production.answer().startsWith('mixed:') && production.weight === 10, production.answer());
  t.equal('1: #1 is where it was', untouched(lab, 1), QUEUED);
  invariants(t, lab, { inDoubt: true });
  // 2. The next run reads the intent and puts production back, the quick way: the stable slot still holds the build.
  result = await lab.drive({ env });
  t.equal('2: recovered; then the change is rolled out again, gets its verdict, and is ejected', [result.state, lab.kinds().slice(-4), lab.labels(1)], ['idle', ['rolled-back:recovered', 'intent', 'rolled-back:production', 'ejected:production'], [LABEL.ejected]]);
  t.equal('2: both ways back were the quick one', lab.records().filter((r) => r.kind === 'rolled-back').map((r) => [r.how, r.took_minutes]), [['shift', 1], ['shift', 1]]);
  t.equal('2: production serves what it served', production.answer(), before);
  invariants(t, lab);
  // 3. A member's branch moves after the candidate was promoted and before main moves. The stable slot no longer
  //    holds the old build, so going back is a deployment: its own record, and eight minutes, not one.
  const two = lab.pr('feat: two', file('two'));
  const three = lab.pr('feat: three', file('three'));
  let pushed;
  lab.forge.hooks.onPromote = () => {
    if (pushed) return;
    pushed = lab.push(`change-${two}`, file('two-more'));
    lab.forge.pushed(two);
  };
  result = await lab.drive({ env });
  const back = lab.records().filter((r) => r.kind === 'rolled-back').at(-1);
  t.equal('3: rolled back for the member that changed, by a deployment', [back.reason, back.how, back.took_minutes], ['member-changed', 'deploy', 8]);
  t.equal('3: the other one lands, rolled out again from the start', [result.state, lab.forge.state(three), lab.forge.state(two), lab.labels(two)], ['idle', 'merged', 'open', []]);
  t.equal('3: production: promoted, deployed back, promoted', lab.deploys().slice(-3), ['group:ok', 'rollback:ok', 'group:ok']);
  invariants(t, lab);
});

rolled('T51', 'migrations: one with a down is taken back out by the rollback, and what was written meanwhile stays written; one with no down has removed the way back, and the queue says so by name instead of pretending to roll back', async (t, lab, production) => {
  // 1. An expand migration, and a build that answers errors.
  lab.pr('feat: a new column, and errors', { ...file('bad'), 'plant/migration-m1': '{"kind": "expand"}\n', 'plant/errors-1': '0.2\n' });
  const before = lab.main();
  const rows = production.rows;
  let result = await lab.drive({ env: ROLL });
  const back = lastRecord(lab, 'rolled-back');
  t.equal('1: a verdict: rolled back and ejected', [result.state, lab.labels(1), lab.kinds().slice(-2)], ['idle', [LABEL.ejected], ['rolled-back:production', 'ejected:production']]);
  t.equal('1: the rollback ran the down, and the schema is what it was', [back.migrations_down, production.schema], [['m1'], []]);
  t.check('1: it restored code, not data: what visitors wrote while the candidate had traffic is still written', production.rows > rows && back.data === 'not restored', `${rows} -> ${production.rows}`);
  t.equal('1: production serves what it served', production.answer(), before);
  invariants(t, lab);
  // 2. The same kind of migration in a build that is fine: it lands, and the migration stays.
  lab.pr('feat: a new column', { ...file('good'), 'plant/migration-m2': '{"kind": "expand"}\n' });
  result = await lab.drive({ env: ROLL });
  t.equal('2: it lands with its migration', [result.state, lab.forge.state(2), production.schema, lastRecord(lab, 'landed').rollout.migrations], ['idle', 'merged', ['m2'], ['m2']]);
  invariants(t, lab);
  // 3. A contract migration (a column dropped: it has no down), and a build that answers errors.
  lab.pr('feat: the old column dropped, and errors', { ...file('worse'), 'plant/migration-m3': '{"kind": "contract"}\n', 'plant/errors-3': '0.2\n' });
  const main = lab.main();
  result = await lab.drive({ env: ROLL });
  t.equal('3: halted, by name', [result.state, result.reason], ['halted', 'roll-forward-only']);
  t.check('3: nothing was rolled back, and nothing says it was', lab.kinds().slice(-2).join(' ') === 'intent halt:roll-forward-only' && !ops(lab).slice(-3).includes('abandon'), `${lab.kinds().slice(-3)} ${ops(lab).slice(-3)}`);
  t.check('3: the halt names the migration and the only way left', lastRecord(lab, 'halt').detail.includes('m3') && lastRecord(lab, 'halt').detail.includes('The only way is forward'), lastRecord(lab, 'halt').detail);
  t.equal('3: traffic is where it was, the migration is still applied, and the stable build was not put in front of a schema it cannot use', [production.weight, production.schema, production.broken], [10, ['m2', 'm3'], '']);
  t.equal('3: main did not move, and the change is not ejected with a comment that says production was rolled back', [lab.main(), untouched(lab, 3)], [main, QUEUED]);
  invariants(t, lab, { halted: 'roll-forward-only', servingUnknown: true });
});

// ---------------------------------------------------------------------------------------------

// One case runs in this process. Several run as child processes, a few at a time, because
// every case is hundreds of short git commands and the cases share nothing.
const wanted = cases.filter(({ id }) => !only.length || only.includes(id));
const unknown = only.filter((id) => !cases.some((c) => c.id === id));
if (unknown.length) { console.error(`no such case: ${unknown.join(', ')}`); process.exit(2); }
let bad = 0;
if (wanted.length === 1) {
  const [{ id, title, run }] = wanted;
  const t = new Checks();
  try { await run(t, await Lab.make(WORK, id, { fault: FAULT })); } catch (error) { t.failures.push(`threw: ${error.stack || error.message}`); }
  if (t.failures.length) { bad++; console.log(`FAIL ${id} ${title}`); for (const failure of t.failures) console.log(`       ${failure}`); }
  else console.log(`ok   ${id} ${title} (${t.count} checks)`);
  if (process.env.QUEUE_TEST_CHILD) process.exit(bad ? 1 : 0);
} else {
  const jobs = Math.max(1, Number(process.env.JOBS) || Math.min(4, Math.floor(os.availableParallelism() / 2)));
  const results = new Map();
  let next = 0;
  const worker = async () => {
    while (next < wanted.length) {
      const { id } = wanted[next++];
      results.set(id, await new Promise((resolve) => {
        const child = spawn(process.execPath, [fileURLToPath(import.meta.url), id], { env: { ...process.env, WORK, QUEUE_TEST_CHILD: '1' } });
        let out = '';
        child.stdout.on('data', (chunk) => { out += chunk; });
        child.stderr.on('data', (chunk) => { out += chunk; });
        child.on('close', (status) => resolve({ status, out: out.trim() }));
      }));
    }
  };
  await Promise.all(Array.from({ length: jobs }, worker));
  for (const { id, title } of wanted) {
    const result = results.get(id);
    if (result.status !== 0) bad++;
    console.log(result.out || `FAIL ${id} ${title}\n       no output, exit ${result.status}`);
  }
}
console.log(bad ? `queue test: ${bad} case(s) did not behave as stated${FAULT ? ` (driver fault planted: ${FAULT})` : ''}` : `queue test: every case behaved as stated${FAULT ? ` (driver fault planted: ${FAULT})` : ''}`);
process.exit(bad ? 1 : 0);
