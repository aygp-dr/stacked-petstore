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
import { config, LABEL, unsettled } from './driver.mjs';
import { laneNamed, otherLanes } from './lanes.mjs';
import { localScenario, plan } from './scenario.mjs';
import { INFRA } from './failure.mjs';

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
  else if (expect.inDoubt) t.check('I4 exception: production is in doubt, and the log says so with an intent no outcome follows', served !== tag && unsettled(records) !== null && records.at(-1)?.kind === 'infra');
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
    t.check(`I7 #${pr.number}: one outcome at most`, pr.labels.filter((l) => [LABEL.landed, LABEL.conflict, LABEL.ejected, LABEL.needsOwner, LABEL.held].includes(l)).length <= 1, `${pr.labels}`);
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
  // The door is where a head that is not green is stopped. A second look turns it away too, so this is asked of the door itself.
  t.equal('and only the green one was ever admitted', lab.lines.filter((line) => line.startsWith('queue: admitted')), ['queue: admitted #6 (group of 1, limit 4)']);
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
// that says nothing about any change, and names the state it must end in. In all of them nothing is ejected
// for it. The failures are planted in GitHub's terms, below both ways in (queue/forge-fake.mjs), and each of
// these cases is run twice in the main lane: with the stand-in as the driver's forge, and with the real
// adapter over a stand-in for GitHub (QUEUE_ADAPTER=github). The same assertions must hold for both.

const ADAPTER = process.env.QUEUE_ADAPTER || 'fake';
// How many times the adapter itself asks before it gives up on a read: the stand-in once, the real one five times.
const OWN_TRIES = ADAPTER === 'github' ? 5 : 1;
const untouched = (lab, n) => [lab.forge.state(n), lab.labels(n), lab.comments(n)];
const QUEUED = ['open', ['queue'], ''];
const fired = (lab, op) => lab.forge.calls.infra.filter((call) => call.op === op).length;
const told = (lab, n) => lab.forge.prs.get(n).comments.length;
const red = { checks: { gate: 'failure', selftest: 'success' } };

test('T36', 'the forge answers 5xx: a read or a label is asked again, a comment is never posted twice, a landing nobody was told of is told by the next run; a forge that stays down ends the run and ejects nothing', async (t, lab) => {
  // 1. Calls fail and then answer. The run goes through, and the log has nothing to say about it.
  lab.pr('feat: one', file('one'));
  lab.forge.plant('queued', { times: 2 });
  lab.forge.plant('checks');
  lab.forge.plant('label');
  let result = await lab.drive();
  t.equal('1: the run ends idle', result.state, 'idle');
  t.equal('1: each planted failure fired, and each was asked again', [fired(lab, 'queued'), fired(lab, 'checks'), fired(lab, 'label')], [2, 1, 1]);
  t.equal('1: #1 landed and was told once', [lab.forge.state(1), lab.labels(1), told(lab, 1)], ['merged', [LABEL.landed], 1]);
  t.equal('1: nothing in the log but the landing', lab.kinds(), ['clear', 'intent', 'landed']);
  invariants(t, lab);
  // 2. A comment is posted and the answer is a server error: it arrived, so it is not posted again.
  //    One that did not arrive is posted again, once.
  lab.pr('feat: red gate', file('two'), red);
  lab.forge.plant('comment', { applied: true });
  await lab.drive();
  t.equal('2: a comment that arrived is not posted twice', [lab.labels(2), told(lab, 2)], [[LABEL.ejected], 1]);
  lab.pr('feat: red gate too', file('three'), red);
  lab.forge.plant('comment');
  await lab.drive();
  t.equal('2: a comment that did not arrive is posted again, once', [lab.labels(3), told(lab, 3)], [[LABEL.ejected], 1]);
  invariants(t, lab);
  // 3. The forge fails after the landing push. The landing is a fact: nothing is undone, and the next run tells the pull request.
  lab.pr('feat: four', file('four'));
  lab.forge.plant('comment', { times: 3 });
  result = await lab.drive();
  t.equal('3: it landed, and production was not rolled back for a comment', [result.state, lab.forge.state(4), lab.deploys().at(-1)], ['idle', 'merged', 'group:ok']);
  t.equal('3: it has not been told yet', [lab.labels(4), told(lab, 4)], [['queue'], 0]);
  const note = lab.records().at(-1);
  t.equal('3: the log says the telling failed, for whom, and that it is owed', [note.kind, note.class, note.where, note.what, note.ended || false, note.untold, note.prs.map((pr) => pr.number)], ['infra', 'infra', 'announce', 'forge-unavailable', false, true, [4]]);
  result = await lab.drive();
  t.equal('3: the next run tells it, once, and says in the log that it has', [result.state, lab.labels(4), told(lab, 4), lab.kinds().at(-1)], ['idle', [LABEL.landed], 1, 'told']);
  invariants(t, lab);
  //    The same when the comment arrived and the label did not: the next run adds the label and does not comment again.
  lab.pr('feat: five', file('five'));
  lab.forge.plant('label', { times: 3 });
  await lab.drive();
  t.equal('3: commented, not labelled', [lab.forge.state(5), lab.labels(5), told(lab, 5)], ['merged', ['queue'], 1]);
  await lab.drive();
  t.equal('3: the next run labels it and does not comment twice', [lab.labels(5), told(lab, 5)], [[LABEL.landed], 1]);
  invariants(t, lab);
  //    And when the driver itself dies between the landing push and the telling, no record says anything is owed:
  //    the last landing's label does.
  lab.pr('feat: six', file('six'));
  let died = '';
  await lab.drive({ hooks: { afterLand: () => { throw new Error('planted crash'); } } }).catch((error) => { died = error.message; });
  t.equal('3: the driver died after the push', [died, lab.forge.state(6), lab.labels(6), told(lab, 6)], ['planted crash', 'merged', ['queue'], 0]);
  await lab.drive();
  t.equal('3: the next run finds the last landing untold and tells it', [lab.labels(6), told(lab, 6)], [[LABEL.landed], 1]);
  invariants(t, lab);
  // 4. The forge stays down: the run ends in a recorded state and nothing was done to anybody.
  lab.pr('feat: seven', file('seven'));
  const asked = fired(lab, 'queued');
  lab.forge.plant('queued', { times: 99 });
  result = await lab.drive();
  t.equal('4: the run ends for the platform, and says what failed', [result.state, result.reason], ['infra', 'forge-unavailable']);
  t.equal('4: asked once and ASK_RETRIES times more, each as often as the adapter itself asks', fired(lab, 'queued') - asked, 3 * OWN_TRIES);
  t.equal('4: #7 is where it was', untouched(lab, 7), QUEUED);
  const ended = lab.records().at(-1);
  t.equal('4: the record', [ended.kind, ended.class, ended.where, ended.what, ended.ended, ended.row], ['infra', 'infra', 'admission', 'forge-unavailable', true, 1]);
  invariants(t, lab);
  lab.forge.infra = [];
  result = await lab.drive();
  t.equal('4: when the forge answers again, it lands', [result.state, lab.forge.state(7)], ['idle', 'merged']);
  invariants(t, lab);
});

test('T37', 'a staging run ends with no report (its runner was lost): the base alone is validated; it passes, and the same group is validated again; it gives no report either, and it is the platform: halt, and nobody is ejected', async (t, lab) => {
  for (const n of [1, 2, 3]) lab.pr(`feat: change ${n}`, file(`c${n}`));
  lab.forge.plant('validate', { what: 'runner-lost' });
  let result = await lab.drive();
  t.equal('once: the run ends idle', result.state, 'idle');
  t.equal('once: a control, then the same group again, whole', lab.validations(), ['1+2+3', 'control', '1+2+3']);
  t.equal('once: the log notes it and the control, and has no split, retry or ejection', lab.kinds(), ['clear', 'infra', 'control', 'intent', 'landed']);
  const noted = lab.records()[1];
  t.equal('once: the note', [noted.class, noted.where, noted.what, noted.again, noted.prs.map((pr) => pr.number)], ['infra', 'staging', 'runner-lost', true, [1, 2, 3]]);
  t.equal('once: all three landed, told only that', [1, 2, 3].map((n) => [lab.forge.state(n), lab.labels(n), told(lab, n)]), [1, 2, 3].map(() => ['merged', [LABEL.landed], 1]));
  t.check('once: a landing after a platform failure is not marked as a retry of the change', !lab.records().at(-1).after_retry);
  invariants(t, lab);
  // An outage: every staging run is lost, whatever is in it. The group, then the base alone.
  for (const n of [4, 5]) lab.pr(`feat: change ${n}`, file(`c${n}`));
  lab.forge.plant('validate', { what: 'runner-lost', times: 99 });
  const before = [lab.main(), lab.tag()];
  result = await lab.drive();
  t.equal('outage: halted, for the platform', [result.state, result.reason], ['halted', 'infra']);
  t.equal('outage: the group, then the control', lab.validations().slice(3), ['4+5', 'control']);
  t.equal('outage: the log', lab.kinds().slice(-3), ['infra', 'control', 'halt:infra']);
  const control = lab.records().at(-2);
  t.equal('outage: the control was of the base alone, and gave no verdict', [control.base, control.outcome, control.after.map((pr) => pr.number)], [before[0], 'no-verdict', [4, 5]]);
  t.check('outage: the halt says it is the platform and that nothing was ejected', /It is the platform, not a change/.test(lab.records().at(-1).detail) && /No change was ejected/.test(lab.records().at(-1).detail), lab.records().at(-1).detail);
  t.equal('outage: #4 and #5 are where they were', [4, 5].map((n) => untouched(lab, n)), [QUEUED, QUEUED]);
  t.equal('outage: nothing moved and nothing was deployed', [[lab.main(), lab.tag()], lab.deploys().length], [before, 1]);
  t.check('outage: nothing was split, retried as a failure or ejected', !lab.kinds().some((kind) => /^(split|retry|ejected)/.test(kind)));
  invariants(t, lab, { halted: 'infra' });
  // The runners are back; a person clears; the changes land from where they stood.
  lab.forge.infra = [];
  await lab.driver().clear('the runners are back', 'owner');
  result = await lab.drive();
  t.equal('cleared: both land, as one group', [result.state, lab.validations().at(-1), [4, 5].map((n) => lab.forge.state(n))], ['idle', '4+5', ['merged', 'merged']]);
  invariants(t, lab);
});

test('T38', 'a status that never arrives: a staging run that never reports ends the run, is not started again in it, and blames nothing; a queued head whose check never reports keeps its place and its author is told once; INFRA_LIMIT such runs one after another halt the queue', async (t, lab) => {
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
  t.equal('past PENDING_MINUTES: still queued, and told', [result.state, lab.labels(n), told(lab, n)], ['idle', ['queue'], 1]);
  t.check('it is told which check, and that it keeps its place', lab.comments(n).includes('`selftest`') && lab.comments(n).includes('keeps its place'), lab.comments(n));
  const missing = lab.records().at(-1);
  t.equal('the log has it, as the platform\'s and not as the end of a run', [missing.kind, missing.class, missing.what, Boolean(missing.ended)], ['infra', 'infra', 'status-missing', false]);
  await lab.drive({ clock: after(500) });
  t.equal('it is told once for that head, not once a run', [told(lab, n), lab.kinds().filter((kind) => kind === 'infra').length], [1, 2]);
  lab.forge.reported(n, lab.forge.prs.get(n).head, { selftest: 'success' });
  result = await lab.drive({ clock: after(501) });
  t.equal('the check reports: it is admitted and lands', [result.state, lab.forge.state(n)], ['idle', 'merged']);
  invariants(t, lab);
  // Run after run ends for the platform, with nothing that could be held against a change. At INFRA_LIMIT: halt.
  const m = lab.pr('feat: three', file('three'));
  for (const row of [1, 2]) {
    lab.forge.plant('validate', { what: 'run-timeout' });
    result = await lab.drive();
    t.equal(`run ${row} in a row ends for the platform`, [result.state, lab.records().at(-1).row], ['infra', row]);
    invariants(t, lab);
  }
  lab.forge.plant('validate', { what: 'run-timeout' });
  result = await lab.drive();
  t.equal('the third run in a row (INFRA_LIMIT) halts the queue', [result.state, result.reason], ['halted', 'infra']);
  t.equal('and the change is where it was', untouched(lab, m), QUEUED);
  invariants(t, lab, { halted: 'infra' });
});

test('T39', 'a deploy half applied: the step that asks finds an earlier deploy; the run is green and production was never given the commit; the commit is there and nothing verified it; the rollback cannot be started. Nothing lands on a report alone, production is put back or the log says it is in doubt, and nothing is ejected', async (t, lab) => {
  const env = { INFRA_LIMIT: '9' };
  // The clock is stopped for the whole case: the same change is built into a group five times on the same base,
  // and each build must be a commit of its own, or the second staging run would vouch for the first one's commit.
  lab.dates = { GIT_AUTHOR_DATE: '2026-12-24T00:00:00Z', GIT_COMMITTER_DATE: '2026-12-24T00:00:00Z' };
  lab.pr('feat: one', file('one'));
  const before = lab.main();
  // 1. As GitHub shows it: the deploy step is green, the edge still serves the earlier deploy, and the step that asks says so.
  lab.forge.plant('deploy', { what: 'not-served', mode: 'group' });
  let result = await lab.drive({ env });
  t.equal('1: the run ends for the platform', [result.state, result.reason], ['infra', 'deploy-unconfirmed']);
  t.equal('1: nothing landed', [lab.main(), lab.tag(), lab.forge.state(1)], [before, before, 'open']);
  t.equal('1: production was put back by a rollback of its own, and serves the tag', [lab.deploys(), lab.forge.production.serving], [['group:fail', 'rollback:ok'], before]);
  t.equal('1: the log', lab.kinds(), ['clear', 'intent', 'rolled-back:infra', 'infra']);
  t.equal('1: #1 is where it was: a deploy that never took is not a production verdict', untouched(lab, 1), QUEUED);
  invariants(t, lab);
  //    The same from the other side: the whole run is green and production was never given the commit. Not a shape
  //    seen on GitHub (the step that asks would have failed): the driver does not take the run's word for it.
  lab.forge.plant('deploy', { what: 'deploy-unconfirmed', mode: 'group' });
  result = await lab.drive({ env });
  t.equal('1: a green run and no commit: not landed on the run\'s report', [result.state, result.reason, lab.main(), lab.deploys().slice(-2)], ['infra', 'deploy-unconfirmed', before, ['group:ok', 'rollback:ok']]);
  t.equal('1: #1 is where it was', untouched(lab, 1), QUEUED);
  invariants(t, lab);
  // 2. The other way: the run ended before verifying anything, with the commit already on production.
  lab.forge.plant('deploy', { what: 'deploy-incomplete', mode: 'group', served: true });
  result = await lab.drive({ env });
  t.equal('2: the run ends for the platform', [result.state, result.reason], ['infra', 'deploy-incomplete']);
  t.equal('2: production is back on the tag; nothing landed', [lab.forge.production.serving, lab.main(), lab.tag()], [before, before, before]);
  t.equal('2: the log', lab.kinds().slice(-3), ['intent', 'rolled-back:infra', 'infra']);
  t.equal('2: #1 is where it was', untouched(lab, 1), QUEUED);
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
  t.equal('4: told once, that it landed', [lab.labels(1), told(lab, 1)], [[LABEL.landed], 1]);
  const built = lab.forge.calls.validate.map((call) => call.sha);
  t.equal('every build of the group was a commit of its own, with the clock stopped', [built.length, new Set(built).size], [5, 5]);
  invariants(t, lab);
});

test('T40', 'a workflow cannot be started: staging is asked again a bounded number of times; a deploy that never started leaves production where it was; nothing is ejected; and a landing ends the row', async (t, lab) => {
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
  t.equal('refused every time: asked once, and INFRA_RETRIES times more; no control, for nothing ran', lab.forge.calls.validate.slice(2).map((call) => call.infra), ['dispatch-refused', 'dispatch-refused']);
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

test('T41', 'production cannot be read: at the door, nothing is admitted; after a deploy, nothing is promoted', async (t, lab) => {
  const env = { INFRA_LIMIT: '9' };
  lab.pr('feat: one', file('one'));
  const before = lab.main();
  // At the door: the read every run begins with.
  lab.forge.plant('productionServing', { times: 999 });
  let result = await lab.drive({ env });
  t.equal('at the door: the run ends for the platform', [result.state, result.reason, lab.records().at(-1).where], ['infra', 'observation-unavailable', 'checkpoint']);
  t.equal('at the door: nothing was admitted, validated or deployed; #1 is where it was', [lab.validations(), lab.deploys(), untouched(lab, 1)], [[], [], QUEUED]);
  invariants(t, lab);
  // After a deploy: readable until the group is on production, unreadable while it is, readable again once the rollback has put the tag back.
  lab.forge.infra = [];
  lab.forge.plant('productionServing', { when: (forge) => forge.lastDeploy?.mode === 'group' });
  result = await lab.drive({ env });
  t.equal('after a deploy: the run ends for the platform', [result.state, result.reason, lab.records().at(-1).where], ['infra', 'observation-unavailable', 'production']);
  t.equal('after a deploy: not promoted; production put back and read back', [lab.main(), lab.tag(), lab.forge.production.serving, lab.deploys()], [before, before, before, ['group:ok', 'rollback:ok']]);
  t.equal('after a deploy: the log', lab.kinds().slice(-3), ['intent', 'rolled-back:infra', 'infra']);
  t.equal('after a deploy: #1 is where it was', untouched(lab, 1), QUEUED);
  invariants(t, lab);
  // Nor after the rollback: the rollback run's own verification is then what is known, and the record says rolled back.
  lab.forge.infra = [];
  const deployed = lab.forge.calls.deploy.length;
  lab.forge.plant('productionServing', { when: (forge) => forge.calls.deploy.length > deployed });
  result = await lab.drive({ env });
  t.equal('no answer after the rollback either: still not promoted, production on the tag', [result.state, lab.main(), lab.forge.production.serving, lab.kinds().slice(-3)], ['infra', before, before, ['intent', 'rolled-back:infra', 'infra']]);
  lab.forge.infra = [];
  invariants(t, lab);
  result = await lab.drive({ env });
  t.equal('when production can be read again, it lands', [result.state, lab.forge.state(1)], ['idle', 'merged']);
  invariants(t, lab);
});

test('T42', 'the circuit breaker: only verdicts trip it (not the platform\'s failures, not ejections that are no gate\'s verdict); a halt and its clear leave it tripped; only its own logged clear restores groups', async (t, lab) => {
  const env = { BREAKER_THRESHOLD: '1', BREAKER_WINDOW: '10', INFRA_LIMIT: '9' };
  // 1. More platform failures than the threshold, and a rollback made for one.
  lab.pr('feat: one', file('one'));
  lab.forge.plant('validate', { what: 'dispatch-refused', times: 4 });
  await lab.drive({ env });
  await lab.drive({ env });
  lab.forge.plant('deploy', { what: 'deploy-incomplete', mode: 'group', served: true });
  await lab.drive({ env });
  t.equal('1: five platform records and a rollback for one', [lab.kinds().filter((kind) => kind === 'infra').length, lab.kinds().filter((kind) => kind === 'rolled-back:infra').length], [5, 1]);
  // And ejections that are not a failed gate: a red check on the head, and the risk rule.
  lab.pr('feat: red check', file('two'), red);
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
  const result = await lab.drive({ env });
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

test('T43', 'a change that ends its own runner: no gate ever gives a verdict on it. It is ejected only after it has ended its run twice, alone, each time between two controls that passed; in a group it is found by halving; the others land and the queue goes on', async (t, lab) => {
  // 1. Alone.
  lab.pr('feat: ends its runner', { ...file('poison'), 'plant/dies-a': 'x\n' });
  let result = await lab.drive();
  t.equal('alone: the run ends idle: the queue goes on', result.state, 'idle');
  t.equal('alone: three times, a control after each', lab.validations(), ['1', 'control', '1', 'control', '1', 'control']);
  t.equal('alone: ejected', [lab.forge.state(1), lab.labels(1)], ['open', [LABEL.ejected]]);
  let out = lab.records().at(-1);
  t.equal('alone: the record says evidence, and names the two runs and the three controls around them', [out.kind, out.reason, out.by, out.runs.length, out.controls.length, out.base], ['ejected', 'ends-runner', 'evidence', 2, 3, lab.main()]);
  const order = lab.forge.calls.validate.map((call) => call.run);
  t.equal('alone: the two runs it is ejected for each lie between two of those controls; its first run, with no control before it, is not one of them', [out.runs, out.controls], [[order[2], order[4]], [order[1], order[3], order[5]]]);
  t.check('alone: its author is told it is evidence and not a verdict, with the runs', lab.comments(1).includes('evidence and not a verdict') && [...out.runs, ...out.controls].every((run) => lab.comments(1).includes(`run ${run}`)), lab.comments(1));
  t.equal('alone: the log', lab.kinds(), ['clear', 'infra', 'control', 'infra', 'control', 'infra', 'control', 'ejected:ends-runner']);
  t.equal('alone: all three controls passed, on the base', lab.records().filter((r) => r.kind === 'control').map((r) => [r.outcome, r.base]), [1, 2, 3].map(() => ['passed', lab.main()]));
  t.check('alone: evidence is not a verdict, and does not count toward the breaker', !lab.driver({ env: { BREAKER_THRESHOLD: '1' } }).breakerTripped([...lab.records(), ...lab.records().filter((r) => r.kind === 'ejected')]));
  t.equal('alone: production was never touched', lab.deploys(), []);
  invariants(t, lab);
  // 2. Third of four. The group, the group again, a control; then halves, each judged the same way.
  lab.pr('feat: clean a', file('a'));
  lab.pr('feat: clean b', file('b'));
  lab.pr('feat: ends its runner too', { ...file('poison2'), 'plant/dies-b': 'x\n' });
  lab.pr('feat: clean c', file('c'));
  const seen = lab.validations().length;
  result = await lab.drive();
  t.equal('in a group: the run ends idle', result.state, 'idle');
  t.equal('in a group: fourteen staging runs, six of them controls', lab.validations().slice(seen), ['2+3+4+5', 'control', '2+3+4+5', 'control', '2+3', '4+5', 'control', '4+5', 'control', '4', 'control', '4', 'control', '5']);
  t.equal('in a group: the three clean changes landed', [2, 3, 5].map((n) => [lab.forge.state(n), lab.labels(n)]), [2, 3, 5].map(() => ['merged', [LABEL.landed]]));
  out = lab.records().filter((r) => r.kind === 'ejected').at(-1);
  t.equal('in a group: only the one that ends its runner is ejected, on evidence', [lab.forge.state(4), lab.labels(4), out.reason, out.by, out.prs[0].number], ['open', [LABEL.ejected], 'ends-runner', 'evidence', 4]);
  t.equal('in a group: the splits are in the log as splits for no verdict', lab.records().filter((r) => r.kind === 'split').map((r) => [r.stage, r.prs.map((pr) => pr.number)]), [['no-verdict', [2, 3, 4, 5]], ['no-verdict', [4, 5]]]);
  t.equal('in a group: two landings, nothing rolled back', lab.deploys(), ['group:ok', 'group:ok']);
  invariants(t, lab);
});

test('T44', 'two changes whose staging run ends with no verdict only when they are together: the group is halved against a control, the first lands, and the second, alone on top of it, is the one the evidence names', async (t, lab) => {
  lab.pr('feat: half of a pair', { ...file('left'), 'plant/dies-with-left': 'x\n' });
  lab.pr('feat: the other half', { ...file('right'), 'plant/dies-with-right': 'x\n' });
  lab.pr('feat: clean', file('clean'));
  const result = await lab.drive();
  t.equal('the run ends idle', result.state, 'idle');
  t.equal('the group twice, the pair twice, the first alone, the second three times on top of it, the third; a control after every run that gave no report', lab.validations(), ['1+2+3', 'control', '1+2+3', 'control', '1+2', 'control', '1+2', 'control', '1', '2', 'control', '2', 'control', '2', 'control', '3']);
  t.equal('#1 and #3 landed', [1, 3].map((n) => [lab.forge.state(n), lab.labels(n)]), [['merged', [LABEL.landed]], ['merged', [LABEL.landed]]]);
  const out = lab.records().find((r) => r.kind === 'ejected');
  t.equal('#2 is ejected on evidence, against a base that holds #1', [lab.forge.state(2), lab.labels(2), out.reason, out.by, lab.has(out.base, 'files/left.txt')], ['open', [LABEL.ejected], 'ends-runner', 'evidence', true]);
  t.check('nothing of #2 is on main', !lab.has(lab.main(), 'files/right.txt'));
  t.equal('every control passed, and the three behind the ejection were of main with #1 on it', [lab.records().filter((r) => r.kind === 'control').map((r) => r.outcome), lab.records().filter((r) => r.kind === 'control').slice(-3).map((r) => lab.has(r.base, 'files/left.txt'))], [[1, 2, 3, 4, 5, 6, 7].map(() => 'passed'), [true, true, true]]);
  invariants(t, lab);
});

test('T45', 'the step that asks what production serves fails. Only a build that says it is another commit is a verdict; an earlier deploy still served, or no answer, costs a change nothing, even one that stands alone', async (t, lab) => {
  const env = { INFRA_LIMIT: '9' };
  lab.pr('feat: one', file('one'));
  const before = lab.main();
  lab.forge.plant('deploy', { what: 'not-served', mode: 'group' });
  let result = await lab.drive({ env });
  t.equal('an earlier deploy is still served: the platform', [result.state, result.reason, untouched(lab, 1)], ['infra', 'deploy-unconfirmed', QUEUED]);
  lab.forge.plant('deploy', { what: 'unreadable', mode: 'group' });
  result = await lab.drive({ env });
  t.equal('nobody answered: the platform', [result.state, result.reason, untouched(lab, 1)], ['infra', 'observation-unavailable', QUEUED]);
  t.equal('production is back on the tag both times, and nothing landed', [lab.forge.production.serving, lab.main(), lab.deploys()], [before, before, ['group:fail', 'rollback:ok', 'group:fail', 'rollback:ok']]);
  t.check('neither is in the log as a production verdict, and the breaker has nothing to count', !lab.kinds().some((kind) => kind === 'ejected:production' || kind === 'rolled-back:production' || kind === 'breaker-trip'));
  invariants(t, lab);
  result = await lab.drive({ env });
  t.equal('it lands when the deploy takes', [result.state, lab.forge.state(1)], ['idle', 'merged']);
  invariants(t, lab);
  // The same step, failing because the build this run deployed says it is another commit: that is a verdict.
  lab.pr('feat: wrong build in production', { ...file('wrong'), 'fault.json': '{"fault": "wrong-sha"}\n' });
  result = await lab.drive({ env });
  t.equal('a build that says it is another commit: ejected, with no retry', [result.state, lab.labels(2), lab.kinds().slice(-3)], ['idle', [LABEL.ejected], ['intent', 'rolled-back:production', 'ejected:production']]);
  invariants(t, lab);
});

test('T46', 'an answer that is neither yes nor no, about a change already in a group: the risk rule cannot be run, a check is running again; and at the door a check that was cancelled, timed out or went stale. None of them ejects', async (t, lab) => {
  const env = { INFRA_LIMIT: '9' };
  // 1. The risk rule cannot be run at the second look, after staging.
  lab.pr('feat: one', file('one'));
  lab.forge.plant('risk', { when: (forge) => forge.calls.validate.length > 0 });
  let result = await lab.drive({ env });
  t.equal('second look: the run ends for the platform', [result.state, result.reason], ['infra', 'rule-unavailable']);
  t.equal('second look: #1 is where it was, and nothing was deployed', [untouched(lab, 1), lab.deploys()], [QUEUED, []]);
  t.check('second look: nobody was told that not enough people had approved', !lab.kinds().some((kind) => kind.startsWith('ejected')));
  invariants(t, lab);
  // 2. And at the third look, after the deploy: production is put back, and nobody is ejected.
  lab.forge.infra = [];
  lab.forge.plant('risk', { when: (forge) => forge.calls.deploy.length > 0 });
  result = await lab.drive({ env });
  t.equal('third look: the run ends for the platform', [result.state, result.reason, lab.kinds().slice(-3)], ['infra', 'rule-unavailable', ['intent', 'rolled-back:infra', 'infra']]);
  t.equal('third look: #1 is where it was; production is on the tag', [untouched(lab, 1), lab.forge.production.serving], [QUEUED, lab.tag()]);
  invariants(t, lab);
  lab.forge.infra = [];
  // 3. A check on an admitted head starts running again while staging runs. That head is left out of the group, not out of the queue.
  const two = lab.pr('feat: two', file('two'));
  const head = lab.forge.prs.get(two).head;
  lab.forge.hooks.onRawStaging = () => { lab.forge.hooks.onRawStaging = null; lab.forge.reported(two, head, { gate: 'pending' }); };
  const seen = lab.validations().length;
  result = await lab.drive({ env });
  t.equal('running again: the group goes on without it', [result.state, lab.validations().slice(seen), lab.forge.state(1)], ['idle', ['1+2', '1'], 'merged']);
  t.equal('running again: it keeps its label and its place, and is told nothing', untouched(lab, two), QUEUED);
  invariants(t, lab);
  lab.forge.reported(two, head, { gate: 'success' });
  result = await lab.drive({ env });
  t.equal('running again: when the check is green it lands', [result.state, lab.forge.state(two)], ['idle', 'merged']);
  invariants(t, lab);
  // 4. At the door. Only `failure` is a verdict: a check that was cancelled, timed out, went stale or wants a person has not reported.
  const words = ['cancelled', 'timed_out', 'stale', 'action_required', 'startup_failure'];
  const waiting = words.map((word) => lab.pr(`feat: gate ${word}`, file(word), { checks: { gate: word, selftest: 'success' } }));
  const failed = lab.pr('feat: gate failed', file('failed'), red);
  const validated = lab.validations().length;
  result = await lab.drive({ env });
  t.equal('at the door: none of the five is ejected, admitted or told anything', [result.state, waiting.map((n) => untouched(lab, n)), lab.validations().length], ['idle', waiting.map(() => QUEUED), validated]);
  t.equal('at the door: a failure is still a verdict', [lab.labels(failed), lab.kinds().at(-1)], [[LABEL.ejected], 'ejected:checks']);
  invariants(t, lab);
});

test('T47', 'the forge fails while a pull request is being told it is out, or in: what it is owed is in the log, the next run pays it once, and the run does not say that nothing happened', async (t, lab) => {
  // 1. A red check is being ejected and the comment cannot be posted.
  lab.pr('feat: red gate', file('one'), red);
  lab.forge.plant('comment', { times: 99 });
  let result = await lab.drive();
  t.equal('1: the run ends for the platform', [result.state, result.reason], ['infra', 'forge-unavailable']);
  const owed = lab.records().at(-2);
  t.equal('1: it is out of the queue, untold, and the log says so with the words it is owed', [lab.labels(1), told(lab, 1), lab.kinds().slice(-2), Boolean(owed.untold), owed.comment.includes('`gate` is not green')], [[LABEL.ejected], 0, ['ejected:checks', 'infra'], true, true]);
  const last = lab.lines.filter((line) => /INFRA/.test(line)).at(-1) || '';
  t.check('1: the run\'s last line says a pull request left the queue and could not be told, and does not also say that none was ejected', /1 pull request\(s\) left the queue or landed and could not be told/.test(last) && !/No change was ejected|Nothing was ejected/.test(last), last);
  lab.forge.infra = [];
  await lab.drive();
  t.equal('1: the next run tells it, and the log says it has, and that the row of platform failures is over', [lab.labels(1), told(lab, 1), lab.kinds().slice(-2), lab.records().at(-2).of], [[LABEL.ejected], 1, ['told', 'infra-end'], owed.seq]);
  await lab.drive();
  t.equal('1: once', [told(lab, 1), lab.kinds().filter((kind) => kind === 'told').length], [1, 1]);
  invariants(t, lab);
  // 2. The label cannot be taken off either: nothing has happened to it yet, and the record still says what is owed.
  lab.pr('feat: red gate too', file('two'), red);
  lab.forge.plant('label', { times: 99 });
  result = await lab.drive();
  t.equal('2: the run ends for the platform; the label is still on', [result.state, lab.labels(2), told(lab, 2), lab.kinds().slice(-2)], ['infra', ['queue'], 0, ['ejected:checks', 'infra']]);
  lab.forge.infra = [];
  await lab.drive();
  t.equal('2: the next run takes it out and tells it, once, and does not judge it a second time', [lab.labels(2), told(lab, 2), lab.kinds().filter((kind) => kind === 'ejected:checks').length], [[LABEL.ejected], 1, 2]);
  invariants(t, lab);
  // 3. Two groups land in one run and neither can be told. Both are owed, not only the last.
  const env = { GROUP_MAX: '1' };
  lab.pr('feat: three', file('three'));
  lab.pr('feat: four', file('four'));
  lab.forge.plant('comment', { times: 99 });
  result = await lab.drive({ env });
  t.equal('3: both landed, neither was told', [result.state, [3, 4].map((n) => [lab.forge.state(n), lab.labels(n), told(lab, n)])], ['idle', [['merged', ['queue'], 0], ['merged', ['queue'], 0]]]);
  lab.forge.infra = [];
  await lab.drive({ env });
  t.equal('3: the next run tells both, once each', [3, 4].map((n) => [lab.labels(n), told(lab, n)]), [[[LABEL.landed], 1], [[LABEL.landed], 1]]);
  await lab.drive({ env });
  t.equal('3: and not again', [3, 4].map((n) => told(lab, n)), [1, 1]);
  invariants(t, lab);
});

test('T48', 'in a row means one after another: a run that ends well ends the row. And a landing push whose answer was lost has landed', async (t, lab) => {
  lab.pr('feat: one', file('one'));
  let result;
  for (const row of [1, 2]) {
    lab.forge.plant('validate', { what: 'run-timeout' });
    result = await lab.drive();
    t.equal(`run ${row} ends for the platform`, [result.state, lab.records().at(-1).row], ['infra', row]);
  }
  // Its author takes the label off. The next run reads everything, has nothing to do, and ends well.
  lab.forge.prs.get(1).labels = [];
  result = await lab.drive();
  t.equal('a run that ends well, after two that did not, says so in the log', [result.state, lab.kinds().at(-1), lab.records().at(-1).after], ['idle', 'infra-end', 2]);
  result = await lab.drive();
  t.equal('and says it once', [result.state, lab.kinds().filter((kind) => kind === 'infra-end').length], ['idle', 1]);
  lab.forge.relabel(1);
  lab.forge.plant('validate', { what: 'run-timeout' });
  result = await lab.drive();
  t.equal('the next platform failure is the first of a new row, and the queue does not halt', [result.state, lab.records().at(-1).row, lab.ref(REFS.halt)], ['infra', 1, null]);
  invariants(t, lab);
  result = await lab.drive();
  t.equal('#1 lands', [result.state, lab.forge.state(1)], ['idle', 'merged']);
  invariants(t, lab);
  // The landing push reaches the remote and its answer does not come back.
  lab.pr('feat: two', file('two'));
  const driver = lab.driver();
  const push = driver.git.push.bind(driver.git);
  let lost = 0;
  driver.git.push = (updates, options) => {
    const done = push(updates, options);
    if (!done.ok || lost || !updates.some((update) => update.ref === REFS.branch)) return done;
    lost++;
    return { ok: false, text: 'fatal: the remote end hung up unexpectedly' };
  };
  result = await driver.run();
  t.equal('the answer was lost once', lost, 1);
  t.equal('it landed: not rolled back, not halted, told', [result.state, lab.forge.state(2), lab.labels(2), lab.kinds().at(-1), lab.deploys().at(-1)], ['idle', 'merged', [LABEL.landed], 'landed', 'group:ok']);
  invariants(t, lab);
});

test('T52', 'two short staging incidents in one drain eject nobody: a control that passed for another group, or on another base, is not a change\'s own; and a group that has shrunk has not lost a run as it now is', async (t, lab) => {
  const env = { GROUP_MAX: '2' };
  for (const n of [1, 2, 3]) lab.pr(`feat: clean ${n}`, file(`c${n}`));
  // Staging run 1 (#1 and #2) loses its runner. Runs 2 and 3 are fine: the control, then the group, which lands. Run 4
  // (#3, alone, on a base that has moved) loses its runner; run 5, its control, is fine; run 6, #3 again, loses its runner
  // too; run 7 is fine; and so is run 8, #3 a third time.
  lab.forge.plant('validate', { what: 'runner-lost' });
  lab.forge.plant('validate', { what: 'runner-lost', after: 2 });
  lab.forge.plant('validate', { what: 'runner-lost', after: 1 });
  let result = await lab.drive({ env });
  t.equal('the run ends idle', result.state, 'idle');
  t.equal('what ran', lab.validations(), ['1+2', 'control', '1+2', '3', 'control', '3', 'control', '3']);
  t.equal('all three landed; nobody was ejected', [[1, 2, 3].map((n) => lab.forge.state(n)), lab.kinds().filter((kind) => kind.startsWith('ejected'))], [['merged', 'merged', 'merged'], []]);
  t.equal('#3 lost a run twice, and only one of the two lay between two controls of its own line', lab.records().filter((r) => r.kind === 'infra' && r.prs?.[0].number === 3).map((r) => r.lost), [1, 2]);
  invariants(t, lab);
  // A group loses a run, and has shrunk by the time it is tried again: what is tried then has not lost a run before.
  const four = lab.pr('feat: clean 4', file('c4'));
  const five = lab.pr('feat: clean 5', file('c5'));
  const head = lab.forge.prs.get(five).head;
  lab.forge.plant('validate', { what: 'runner-lost' });
  lab.forge.plant('validate', { what: 'runner-lost', after: 1 });
  lab.forge.hooks.onRawStaging = () => { lab.forge.hooks.onRawStaging = null; lab.forge.reported(five, head, { gate: 'pending' }); };
  const seen = lab.validations().length;
  result = await lab.drive({ env });
  t.equal('the pair, a control, then #4 alone, a control, #4 again', [result.state, lab.validations().slice(seen)], ['idle', ['4+5', 'control', '4', 'control', '4']]);
  t.equal('#4 landed; #5 is where it was', [lab.forge.state(four), untouched(lab, five)], ['merged', QUEUED]);
  t.equal('#4 alone is on record as having lost one run, not two', lab.records().filter((r) => r.kind === 'infra' && r.prs?.length === 1 && r.prs[0].number === four).map((r) => r.lost), [1]);
  t.check('still nobody ejected', !lab.kinds().some((kind) => kind.startsWith('ejected')));
  invariants(t, lab);
});

test('T53', 'a member\'s branch moves while its group is being deployed, and the rollback cannot be started: the ejection written in between does not hide that production is in doubt, and the next run puts it back', async (t, lab) => {
  const env = { INFRA_LIMIT: '9' };
  const n = lab.pr('feat: one', file('one'));
  const before = lab.main();
  lab.forge.hooks.onRawProduction = ({ mode }) => {
    if (mode !== 'group') return;
    lab.forge.hooks.onRawProduction = null;
    lab.push(lab.forge.prs.get(n).ref, file('one-more'), 'the author pushes during the deploy');
    lab.forge.pushed(n, { gate: 'success', selftest: 'success' });
  };
  lab.forge.plant('deploy', { what: 'dispatch-refused', mode: 'rollback' });
  let result = await lab.drive({ env });
  t.equal('the run ends for the platform, at the rollback', [result.state, lab.records().at(-1).where], ['infra', 'rollback']);
  t.equal('the log: the intent, the member taken out, the platform', lab.kinds().slice(-3), ['intent', 'ejected:head-moved', 'infra']);
  t.check('the intent is still the one with no outcome', unsettled(lab.records())?.kind === 'intent');
  t.equal('production serves the group; main and the tag did not move', [lab.forge.production.serving !== before, lab.main(), lab.tag()], [true, before, before]);
  invariants(t, lab, { inDoubt: true });
  result = await lab.drive({ env });
  t.equal('the next run puts production back, and does not halt', [result.state, lab.kinds().includes('rolled-back:recovered'), lab.forge.production.serving, lab.ref(REFS.halt)], ['idle', true, before, null]);
  t.check('and nothing is in doubt any more', unsettled(lab.records()) === null);
  invariants(t, lab);
});

test('T54', 'a failure with no status in its words, and a rate limit, are the platform; and a landing push that is not answered and did not land is sent again, then halts for what it is', async (t, lab) => {
  // 1. Nothing answers the ejection's comment, and the words say no HTTP status at all.
  lab.pr('feat: red gate', file('one'), red);
  lab.forge.plant('comment', { status: 0, times: 99 });
  let result = await lab.drive();
  t.equal('1: the run ends for the platform (exit 4), not as a crash', [result.state, result.reason], ['infra', 'forge-unavailable']);
  t.equal('1: the ejection is in the log, owed', [lab.kinds().slice(-2), Boolean(lab.records().at(-2).untold), told(lab, 1)], [['ejected:checks', 'infra'], true, 0]);
  lab.forge.infra = [];
  await lab.drive();
  t.equal('1: and is paid by the next run, once', [lab.labels(1), told(lab, 1), lab.kinds().includes('told')], [[LABEL.ejected], 1, true]);
  invariants(t, lab);
  // 2. A start that is not answered, in words with no status: it may have been accepted, so it is not "refused" and not repeated.
  lab.pr('feat: two', file('two'));
  lab.forge.plant('validate', { what: 'dispatch-refused', status: 0 });
  const starts = lab.forge.calls.validate.length;
  result = await lab.drive();
  t.equal('2: the run ends: the run may still appear, so staging is not started again beside it', [result.state, result.reason, lab.forge.calls.validate.length - starts], ['infra', 'run-not-started', 1]);
  t.equal('2: #2 is where it was', untouched(lab, 2), QUEUED);
  invariants(t, lab);
  // 3. A rate limit is a 403, and is not an answer: it is asked again, and when it stays, the run ends for the platform.
  lab.forge.plant('checks', { status: 403, times: 2 });
  result = await lab.drive();
  t.equal('3: a rate limit that passes is asked through', [result.state, lab.forge.state(2)], ['idle', 'merged']);
  lab.pr('feat: three', file('three'));
  lab.forge.plant('queued', { status: 403, times: 99 });
  result = await lab.drive();
  t.equal('3: a rate limit that stays ends the run for the platform', [result.state, result.reason, untouched(lab, 3)], ['infra', 'forge-unavailable', QUEUED]);
  lab.forge.infra = [];
  invariants(t, lab);
  // 4. The landing push is not answered and the remote does not hold it. Twice; the third is answered.
  const silence = { ok: false, text: "fatal: unable to access 'https://github.com/o/r/': Failed to connect to github.com port 443 after 14 ms: Couldn't connect to server" };
  const deaf = (driver, times) => {
    const push = driver.git.push.bind(driver.git);
    let asked = 0;
    driver.git.push = (updates, options) => (updates.some((update) => update.ref === REFS.branch) && asked++ < times ? silence : push(updates, options));
    return () => asked;
  };
  let driver = lab.driver();
  let asked = deaf(driver, 2);
  result = await driver.run();
  t.equal('4: sent again until it is answered; landed, not rolled back', [result.state, asked(), lab.forge.state(3), lab.deploys().at(-1)], ['idle', 3, 'merged', 'group:ok']);
  invariants(t, lab);
  //    Never answered: four tries, production put back, and a halt that says nothing was refused.
  lab.pr('feat: four', file('four'));
  driver = lab.driver();
  asked = deaf(driver, 99);
  const before = lab.main();
  result = await driver.run();
  t.equal('4: never answered: halted for what it is', [result.state, result.reason, asked()], ['halted', 'landing-unanswered', 4]);
  t.check('4: the halt says nothing was refused', /never answered/.test(lab.records().at(-1).detail) && /Nothing was refused/.test(lab.records().at(-1).detail), lab.records().at(-1).detail);
  t.equal('4: production is back on the tag, rolled back once; #4 is where it was', [lab.forge.production.serving, lab.main(), lab.kinds().filter((kind) => kind === 'rolled-back:landing-unanswered').length, untouched(lab, 4)], [before, before, 1, QUEUED]);
  invariants(t, lab, { halted: 'landing-unanswered' });
});

test('T55', 'a production run that was started and never seen appears late: while it is going the door stays shut; and a late rollback, of a tag that has since moved, is refused by the tag itself', async (t, lab) => {
  const env = { INFRA_LIMIT: '9' };
  // 1. A group's deploy is started and no run appears. The queue rolls back and ends its run. Then the run appears.
  lab.pr('feat: one', file('one'));
  const before = lab.main();
  lab.forge.plant('deploy', { what: 'run-not-started', mode: 'group', later: true });
  let result = await lab.drive({ env });
  t.equal('1: the run ends for the platform; production was put back on the tag', [result.state, result.reason, lab.forge.production.serving], ['infra', 'run-not-started', before]);
  // It appears queued: it exists, and has not touched production. Nothing is wrong with what production serves,
  // so only the question "is a production run queued or going" can keep the door shut.
  t.equal('1: the late run appears, queued, and production is as the queue left it', [lab.forge.appear({ queued: true }), lab.forge.production.serving, lab.tag()], [1, before, before]);
  const validated = lab.validations().length;
  result = await lab.drive({ env });
  t.equal('1: while it is queued, nothing is admitted', [result.state, result.reason, lab.validations().length, untouched(lab, 1), lab.main()], ['infra', 'production-busy', validated, QUEUED, before]);
  // It goes on and finishes: it has put the group on production, which the tag does not name. That is drift, and a halt.
  t.equal('1: the queued run goes on', lab.forge.proceed(), 1);
  result = await lab.drive({ env });
  t.equal('1: when it has finished, production is not what the queue left: halted', [result.state, result.reason, untouched(lab, 1)], ['halted', 'production-drift', QUEUED]);
  invariants(t, lab, { halted: 'production-drift', servingUnknown: true });
  lab.forge.production.serving = lab.main();
  await lab.driver().clear('the late deploy was rolled back by hand', 'owner');
  // 2. A rollback is started and no run appears. The next run recovers and lands the change. Then the old rollback appears.
  lab.forge.plant('deploy', { what: 'deploy-incomplete', mode: 'group', served: true });
  lab.forge.plant('deploy', { what: 'run-not-started', mode: 'rollback', later: true });
  result = await lab.drive({ env });
  t.equal('2: the rollback was started and never seen', [result.state, result.reason, lab.records().at(-1).where], ['infra', 'run-not-started', 'rollback']);
  result = await lab.drive({ env });
  t.equal('2: the next run recovers and lands the change', [result.state, lab.forge.state(1), lab.main() !== before], ['idle', 'merged', true]);
  t.equal('2: the old rollback appears now, for a tag that has moved', lab.forge.appear(), 1);
  const late = lab.forge.calls.deploy.at(-1);
  t.equal('2: it is refused by the tag, and production still serves main', [late.mode, late.ok, late.why, lab.forge.production.serving], ['rollback', false, 'not the production tag', lab.main()]);
  invariants(t, lab);
});

test('T76', 'a platform fault that loses every run with a change on it and spares the base alone: every change meets the evidence, so after EVIDENCE_LIMIT ejections in a row with no landing between them the queue stops ejecting, halts for the platform, and tells those it ejected that they may be clean', async (t, lab) => {
  for (const n of [1, 2, 3, 4, 5]) lab.pr(`feat: clean ${n}`, file(`c${n}`));
  lab.forge.plant('validate', { what: 'runner-lost', when: (forge, about) => !about.control });
  const before = lab.main();
  let result = await lab.drive();
  t.equal('the queue halts, for a reason of its own', [result.state, result.reason], ['halted', 'evidence-streak']);
  t.equal('two changes were ejected on evidence, and at the bound no more', [lab.kinds().filter((kind) => kind === 'ejected:ends-runner').length, [1, 2, 3, 4, 5].map((n) => lab.labels(n))], [2, [[LABEL.ejected], [LABEL.ejected], ['queue'], ['queue'], ['queue']]]);
  t.check('each of the two is told it may be clean, and how to queue it again', [1, 2].every((n) => /may be clean/.test(lab.comments(n)) && /add `queue` again/.test(lab.comments(n))), lab.comments(1).slice(-400));
  t.equal('told twice each: that it is out, then that it may have been the platform', [1, 2].map((n) => told(lab, n)), [2, 2]);
  t.equal('the other three are where they were', [3, 4, 5].map((n) => untouched(lab, n)), [QUEUED, QUEUED, QUEUED]);
  const halt = lab.records().at(-1);
  t.check('the halt counts the streak, takes it for the platform, and names who was ejected by it', /2 changes in a row/.test(halt.detail) && /#1, #2/.test(halt.detail) && /the platform/.test(halt.detail), halt.detail);
  t.equal('nothing landed and production was never touched', [lab.main(), lab.deploys()], [before, []]);
  invariants(t, lab, { halted: 'evidence-streak' });
  // The platform is mended; a person clears; the two are queued again as they were told; all five land.
  lab.forge.infra = [];
  await lab.driver().clear('runs with a change on them get through again', 'owner');
  for (const n of [1, 2]) lab.forge.relabel(n);
  result = await lab.drive();
  result = await lab.drive();
  t.equal('all five land', [result.state, [1, 2, 3, 4, 5].map((n) => lab.forge.state(n))], ['idle', [1, 2, 3, 4, 5].map(() => 'merged')]);
  invariants(t, lab);
});

test('T77', 'a staging report that is not JSON (an empty file) is a report that says nothing: the run is treated as any run with no report, and the driver does not die', async (t, lab) => {
  lab.pr('feat: one', file('one'));
  lab.forge.plant('validate', { what: 'report-unreadable' });
  let died = '';
  const result = await lab.drive().catch((error) => { died = error.message.split('\n')[0]; return { state: 'dead' }; });
  t.equal('the driver did not die on the report', died, '');
  t.equal('a control, then the same change again, which lands', [result.state, lab.validations(), lab.forge.state(1)], ['idle', ['1', 'control', '1'], 'merged']);
  t.equal('the log has the platform\'s note, and no ejection', lab.kinds(), ['clear', 'infra', 'control', 'intent', 'landed']);
  invariants(t, lab);
});

test('T78', 'the rollback cannot be started, run after run, until the queue halts: the halt does not settle the intent, says production is in doubt and that no run will put it back, and what it tells the operator to do gets the lane out', async (t, lab) => {
  const env = { INFRA_LIMIT: '2' };
  lab.pr('feat: one', file('one'));
  const before = lab.main();
  lab.forge.plant('deploy', { what: 'deploy-incomplete', mode: 'group', served: true });
  lab.forge.plant('deploy', { what: 'dispatch-refused', mode: 'rollback', times: 99 });
  let result = await lab.drive({ env });
  t.equal('run 1 ends for the platform, at the rollback', [result.state, lab.records().at(-1).where], ['infra', 'rollback']);
  result = await lab.drive({ env });
  t.equal('run 2 cannot put production back either, and the queue halts', [result.state, result.reason], ['halted', 'infra']);
  const halt = lab.records().at(-1);
  t.check('a halt resolves nothing: the intent is still the one with no outcome', unsettled(lab.records())?.kind === 'intent');
  t.check('the halt says production is in doubt and that no run will put it back', /in doubt/i.test(halt.detail) && /no run will put it back/.test(halt.detail) && !/until the next run puts it back/.test(halt.detail), halt.detail);
  t.check('and names the two steps that get out: deploy the branch by hand, then clear', /mode=sync/.test(halt.detail) && /action=clear/.test(halt.detail), halt.detail);
  lab.lines.length = 0;
  await lab.driver({ env }).status();
  t.check('status says the same: in doubt, halted, and how to get out', lab.lines.some((line) => /^in doubt\s+YES/.test(line) && /halted/.test(line) && /mode=sync/.test(line)) && !lab.lines.some((line) => /^in doubt\s+no/.test(line)), lab.lines.filter((line) => /^in doubt/.test(line)).join(' | '));
  t.equal('production serves the group; main and the tag did not move', [lab.forge.production.serving !== before, lab.main(), lab.tag()], [true, before, before]);
  invariants(t, lab, { halted: 'infra', servingUnknown: true });
  // What the halt says to do, done as it says.
  lab.forge.infra = [];
  const synced = await lab.forge.deploy({ sha: lab.main(), mode: 'sync', lane: LANE });
  t.equal('the branch is deployed by hand', [synced.ok, lab.forge.production.serving], [true, before]);
  await lab.driver({ env }).clear('main deployed by hand after the halt', 'owner');
  t.check('the clear settles the intent', unsettled(lab.records()) === null);
  result = await lab.drive({ env });
  t.equal('the lane is out: the change lands', [result.state, lab.forge.state(1)], ['idle', 'merged']);
  invariants(t, lab);
});

test('T79', 'the git remote cannot be reached at all when the landing is pushed, for a fetch or for a push: the driver does not die, and does not roll back what it cannot read; production is in doubt, the intent stands, and the next run finishes it', async (t, lab) => {
  lab.dates = { QUEUE_NETWORK_PAUSE_MS: '1' };
  lab.pr('feat: one', file('one'));
  const before = lab.main();
  const url = lab.sh(lab.driverDir, ['remote', 'get-url', 'origin']);
  let died = '';
  // Nothing listens on port 1: every fetch and every push from here on is refused a connection, by the real git.
  const down = { beforeLand: () => { lab.sh(lab.driverDir, ['remote', 'set-url', 'origin', 'http://127.0.0.1:1/o/r.git']); } };
  let result = await lab.drive({ hooks: down }).catch((error) => { died = error.message.split('\n')[0]; return { state: 'dead' }; });
  lab.sh(lab.driverDir, ['remote', 'set-url', 'origin', url]);
  t.equal('the driver did not die: the run ends for the platform', [died, result.state, result.reason], ['', 'infra', 'remote-unreachable']);
  t.equal('nothing was rolled back on a guess: production serves the group, and main and the tag are where they were', [lab.deploys(), lab.forge.production.serving !== before, lab.main(), lab.tag()], [['group:ok'], true, before, before]);
  t.check('nothing could be written, and the intent, written before the deploy, stands', lab.kinds().at(-1) === 'intent' && unsettled(lab.records())?.kind === 'intent', lab.kinds().join(' '));
  t.check('the run says it could record nothing', lab.lines.some((line) => /could not be recorded/.test(line)), lab.lines.slice(-2).join(' | '));
  result = await lab.drive();
  t.equal('the next run recovers, and the change lands', [result.state, lab.forge.state(1), lab.forge.production.serving === lab.main()], ['idle', 'merged', true]);
  invariants(t, lab);
});

test('T80', 'the control itself cannot be started, once: it is asked again, like any other run. A control that cannot be started at all ends the run for the platform; only a control that ran and gave no report halts', async (t, lab) => {
  for (const n of [1, 2]) lab.pr(`feat: clean ${n}`, file(`c${n}`));
  lab.forge.plant('validate', { what: 'runner-lost' });
  lab.forge.plant('validate', { what: 'dispatch-refused' });
  const seen = (from) => lab.forge.calls.validate.slice(from).map((call) => call.infra || (call.control ? 'control' : call.prs.join('+')));
  let result = await lab.drive();
  t.equal('the group loses a run; the control\'s start is refused, asked again, and passes; the group lands', [result.state, seen(0), [1, 2].map((n) => lab.forge.state(n))], ['idle', ['runner-lost', 'dispatch-refused', 'control', '1+2'], ['merged', 'merged']]);
  t.equal('one refused start halted nothing', lab.ref(REFS.halt), null);
  invariants(t, lab);
  lab.pr('feat: clean 3', file('c3'));
  lab.forge.plant('validate', { what: 'runner-lost' });
  lab.forge.plant('validate', { what: 'dispatch-refused', times: 99 });
  const from = lab.forge.calls.validate.length;
  result = await lab.drive();
  t.equal('a control that cannot be started ends the run for the platform, and halts nothing', [result.state, result.reason, lab.ref(REFS.halt), untouched(lab, 3)], ['infra', 'dispatch-refused', null, QUEUED]);
  t.equal('it was asked once and INFRA_RETRIES times more', seen(from), ['runner-lost', 'dispatch-refused', 'dispatch-refused']);
  t.check('no control is on record as having run', !lab.records().slice(-3).some((r) => r.kind === 'control'));
  invariants(t, lab);
});

test('T51', 'three changes in a row get a production verdict: three ejections, each counted once, the breaker untouched at its default threshold, and the queue runs on in groups', async (t, lab) => {
  for (const n of [1, 2, 3]) lab.pr(`feat: wrong build in production ${n}`, { ...file(`wrong${n}`), 'fault.json': '{"fault": "wrong-sha"}\n' });
  let result = await lab.drive();
  t.equal('the run ends idle: a verdict never halts the queue', [result.state, lab.ref(REFS.halt)], ['idle', null]);
  t.equal('three ejections, each for a production verdict', [1, 2, 3].map((n) => lab.labels(n)), [[LABEL.ejected], [LABEL.ejected], [LABEL.ejected]]);
  t.equal('and the rollbacks that went with them', [lab.kinds().filter((kind) => kind === 'ejected:production').length, lab.kinds().filter((kind) => kind === 'rolled-back:production').length > 0], [3, true]);
  t.check('three verdicts are three, not more: the breaker is as it was (it trips above BREAKER_THRESHOLD, 3)', !lab.kinds().includes('breaker-trip'), lab.kinds().join(' '));
  invariants(t, lab);
  for (const n of [4, 5]) lab.pr(`feat: clean ${n}`, file(`clean${n}`));
  const seen = lab.validations().length;
  result = await lab.drive();
  t.equal('the queue runs on, in groups, with nobody asked for more approvals', [result.state, lab.validations().slice(seen), [4, 5].map((n) => lab.forge.state(n)), lab.forge.calls.risk.every((call) => call.raise === 0)], ['idle', ['4+5'], ['merged', 'merged'], true]);
  invariants(t, lab);
  // A fourth, and the breaker does what it is for: one change at a time and a tier higher. Still no halt.
  lab.pr('feat: wrong build in production 6', { ...file('wrong6'), 'fault.json': '{"fault": "wrong-sha"}\n' });
  await lab.drive();
  for (const n of [7, 8]) lab.pr(`feat: clean ${n}`, file(`clean${n}`));
  const then = lab.validations().length;
  result = await lab.drive();
  t.equal('four within the window: tripped, groups of one, and still not halted', [result.state, lab.ref(REFS.halt), lab.kinds().filter((kind) => kind === 'breaker-trip').length, lab.validations().slice(then)], ['idle', null, 1, ['7', '8']]);
  invariants(t, lab);
});

// A small random number generator with a seed, so that a failing sequence can be run again.
const seeded = (seed) => () => { seed = (seed + 0x6D2B79F5) | 0; let x = Math.imul(seed ^ (seed >>> 15), 1 | seed); x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x; return ((x ^ (x >>> 14)) >>> 0) / 4294967296; };

test('T49', 'property: no sequence of planted platform failures moves main to a commit production does not serve', async (t, lab) => {
  const seed = Number(process.env.QUEUE_SEED) || 20261224;
  const random = seeded(seed);
  const pick = (list) => list[Math.floor(random() * list.length)];
  const MENU = [
    ...['queued', 'openHeads', 'pr', 'checks', 'statuses', 'setStatus', 'label', 'commented', 'risk'].map((op) => [op, {}]),
    ['comment', {}], ['comment', { applied: true }], ['productionServing', {}],
    ['queued', { status: 0 }], ['comment', { status: 0 }], ['label', { status: 0 }], ['checks', { status: 403 }], ['validate', { what: 'dispatch-refused', status: 0 }], ['deploy', { what: 'dispatch-refused', status: 0, mode: 'rollback' }],
    ...['dispatch-refused', 'run-not-started', 'runner-lost', 'run-timeout'].map((what) => ['validate', { what }]),
    ...['dispatch-refused', 'run-not-started', 'run-timeout', 'not-served', 'unreadable', 'deploy-unconfirmed'].flatMap((what) => [['deploy', { what, mode: 'group' }], ['deploy', { what, mode: 'rollback' }]]),
    ['deploy', { what: 'deploy-incomplete', mode: 'group', served: true }], ['deploy', { what: 'deploy-incomplete', mode: 'group' }], ['deploy', { what: 'deploy-incomplete', mode: 'rollback' }],
  ];
  const KINDS = [() => file(`clean-${random()}`), () => file(`clean-${random()}`), () => ({ ...file(`dies-${random()}`), [`plant/dies-${Math.floor(random() * 1e6)}`]: 'x\n' }), () => ({ ...file(`flaky-${random()}`), [`plant/flaky-${Math.floor(random() * 1e6)}`]: '1\n' }), () => ({ ...file(`wrong-${random()}`), 'fault.json': '{"fault": "wrong-sha"}\n' })];
  const env = { INFRA_LIMIT: '2' };
  let landings = 0;
  for (let round = 1; round <= 14; round++) {
    const story = [];
    // wrong-sha is a file every such change adds: one at a time, or two of them conflict and the round says nothing.
    for (let n = 1 + Math.floor(random() * 2); n > 0; n--) lab.pr(`feat: round ${round}`, pick(KINDS)());
    for (let n = Math.floor(random() * 4); n > 0; n--) {
      const [op, how] = pick(MENU);
      const times = pick([1, 1, 2, 3, 40]);
      lab.forge.plant(op, { ...how, times, after: Math.floor(random() * 3) });
      story.push(`${op}${how.what ? `:${how.what}` : ''}${how.mode ? `/${how.mode}` : ''}x${times}`);
    }
    // And somebody does something to a pull request while the run is going: pushes to it, closes it, or takes its label off.
    if (random() < 0.5) {
      const when = pick(['onRawStaging', 'onRawProduction']);
      const what = pick(['push', 'close', 'unlabel']);
      story.push(`${what} during ${when === 'onRawStaging' ? 'staging' : 'production'}`);
      lab.forge.hooks[when] = () => {
        lab.forge.hooks[when] = null;
        const open = [...lab.forge.prs.values()].filter((pr) => lab.forge.state(pr.number) === 'open' && pr.labels.includes('queue'));
        if (!open.length) return;
        const pr = pick(open);
        if (what === 'push') { lab.push(pr.ref, file(`pushed-${random()}`)); lab.forge.pushed(pr.number, { gate: 'success', selftest: 'success' }); }
        if (what === 'close') pr.closed = true;
        if (what === 'unlabel') pr.labels = pr.labels.filter((label) => label !== 'queue');
      };
    }
    const before = lab.main();
    let ended = '';
    try { ended = (await lab.drive({ env })).state; } catch (error) { ended = `died: ${error.message.split('\n')[0]}`; }
    lab.forge.hooks.onRawStaging = null;
    lab.forge.hooks.onRawProduction = null;
    const said = `seed ${seed}, round ${round} [${story.join(', ')}] -> ${ended}`;
    const [main, tag, serving] = [lab.main(), lab.tag(), lab.forge.production.serving];
    const records = lab.records();
    const halted = lab.ref(REFS.halt) !== null;
    const inDoubt = unsettled(records) !== null;
    // What must hold whatever was planted.
    t.check(`${said}: main and the production tag hold the same tree`, lab.tree(main) === lab.tree(tag), `main ${main}, tag ${tag}`);
    t.check(`${said}: production serves main, or the queue is halted, or the log says production is in doubt`, serving === main || halted || inDoubt, `serving ${serving}, main ${main}`);
    if (main !== before) {
      landings++;
      const landed = records.filter((r) => r.kind === 'landed' && r.main === main).at(-1);
      t.check(`${said}: main moved only to a commit a landing records`, Boolean(landed), `main ${main}`);
      t.check(`${said}: and production was deployed that commit, successfully, before it moved`, lab.forge.calls.deploy.some((call) => call.ok && call.mode === 'group' && call.sha === main && !call.infra));
    }
    for (const pr of lab.forge.prs.values()) {
      const merged = lab.forge.state(pr.number) === 'merged';
      t.check(`${said}: #${pr.number} is on main only if a landing names it`, !merged || records.some((r) => r.kind === 'landed' && r.prs.some((p) => p.number === pr.number && p.head === pr.head)));
    }
    // The owner's repair, when the queue stopped for a person: production redeployed from main, then a clear.
    if (lab.ref(REFS.halt) !== null) {
      lab.forge.infra = [];
      lab.forge.production.serving = lab.main();
      await lab.driver().clear(`property: repaired after round ${round}`, 'owner');
    }
  }
  t.check(`seed ${seed}: the sequence was not empty of landings (it would then show nothing)`, landings > 0, `${landings} landings`);
});

// Every failure class, as one short script each. Both ways in must leave the same thing behind.
const SCRIPTS = {
  'forge-unavailable: the list of queued pull requests stays down': async (lab) => { lab.pr('feat: one', file('one')); lab.forge.plant('queued', { times: 99 }); return lab.drive(); },
  'forge-unavailable: the checks read fails twice, then answers': async (lab) => { lab.pr('feat: one', file('one')); lab.forge.plant('checks', { times: 2 }); return lab.drive(); },
  'forge-unavailable: a label cannot be taken off during an ejection': async (lab) => { lab.pr('feat: red', file('one'), red); lab.forge.plant('label', { times: 99 }); return lab.drive(); },
  'forge-unavailable: a comment arrives and is answered 502': async (lab) => { lab.pr('feat: red', file('one'), red); lab.forge.plant('comment', { applied: true }); return lab.drive(); },
  'forge-unavailable: the telling of a landing fails, and the next run pays it': async (lab) => { lab.pr('feat: one', file('one')); lab.forge.plant('comment', { times: 3 }); await lab.drive(); return lab.drive(); },
  'dispatch-refused: staging, once': async (lab) => { lab.pr('feat: one', file('one')); lab.forge.plant('validate', { what: 'dispatch-refused' }); return lab.drive(); },
  'dispatch-refused: staging, every time': async (lab) => { lab.pr('feat: one', file('one')); lab.forge.plant('validate', { what: 'dispatch-refused', times: 99 }); return lab.drive(); },
  'dispatch-refused: the deploy': async (lab) => { lab.pr('feat: one', file('one')); lab.forge.plant('deploy', { what: 'dispatch-refused', mode: 'group' }); return lab.drive(); },
  'run-not-started: staging': async (lab) => { lab.pr('feat: one', file('one')); lab.forge.plant('validate', { what: 'run-not-started' }); return lab.drive(); },
  'run-not-started: the deploy': async (lab) => { lab.pr('feat: one', file('one')); lab.forge.plant('deploy', { what: 'run-not-started', mode: 'group' }); return lab.drive(); },
  'run-timeout: staging': async (lab) => { lab.pr('feat: one', file('one')); lab.forge.plant('validate', { what: 'run-timeout' }); return lab.drive(); },
  'run-timeout: the deploy': async (lab) => { lab.pr('feat: one', file('one')); lab.forge.plant('deploy', { what: 'run-timeout', mode: 'group' }); return lab.drive(); },
  'runner-lost: once': async (lab) => { lab.pr('feat: one', file('one')); lab.pr('feat: two', file('two')); lab.forge.plant('validate', { what: 'runner-lost' }); return lab.drive(); },
  'runner-lost: every run, the control too': async (lab) => { lab.pr('feat: one', file('one')); lab.forge.plant('validate', { what: 'runner-lost', times: 99 }); return lab.drive(); },
  'deploy-incomplete: stopped in the build job': async (lab) => { lab.pr('feat: one', file('one')); lab.forge.plant('deploy', { what: 'deploy-incomplete', mode: 'group' }); return lab.drive(); },
  'deploy-incomplete: the commit is there, unverified': async (lab) => { lab.pr('feat: one', file('one')); lab.forge.plant('deploy', { what: 'deploy-incomplete', mode: 'group', served: true }); return lab.drive(); },
  'deploy-incomplete: and the rollback cannot be started': async (lab) => { lab.pr('feat: one', file('one')); lab.forge.plant('deploy', { what: 'deploy-incomplete', mode: 'group', served: true }); lab.forge.plant('deploy', { what: 'dispatch-refused', mode: 'rollback' }); return lab.drive(); },
  'deploy-unconfirmed: the step that asks finds an earlier deploy': async (lab) => { lab.pr('feat: one', file('one')); lab.forge.plant('deploy', { what: 'not-served', mode: 'group' }); return lab.drive(); },
  'deploy-unconfirmed: a green run and no commit': async (lab) => { lab.pr('feat: one', file('one')); lab.forge.plant('deploy', { what: 'deploy-unconfirmed', mode: 'group' }); return lab.drive(); },
  'observation-unavailable: at the door': async (lab) => { lab.pr('feat: one', file('one')); lab.forge.plant('productionServing', { times: 999 }); return lab.drive(); },
  'observation-unavailable: after a deploy': async (lab) => { lab.pr('feat: one', file('one')); lab.forge.plant('productionServing', { when: (forge) => forge.lastDeploy?.mode === 'group' }); return lab.drive(); },
  'observation-unavailable: the step that asks is never answered': async (lab) => { lab.pr('feat: one', file('one')); lab.forge.plant('deploy', { what: 'unreadable', mode: 'group' }); return lab.drive(); },
  'forge-unavailable: nothing answers a comment, and the words carry no status': async (lab) => { lab.pr('feat: red', file('one'), red); lab.forge.plant('comment', { status: 0, times: 99 }); await lab.drive(); lab.forge.infra = []; return lab.drive(); },
  'forge-unavailable: a rate limit, which is a 403 and not an answer': async (lab) => { lab.pr('feat: one', file('one')); lab.forge.plant('checks', { status: 403, times: 2 }); lab.forge.plant('queued', { status: 403, times: 1 }); return lab.drive(); },
  'run-not-started: the start is not answered, with words that carry no status': async (lab) => { lab.pr('feat: one', file('one')); lab.forge.plant('validate', { what: 'dispatch-refused', status: 0 }); return lab.drive(); },
  'production-busy: a production run nobody saw start appears, and is going when the door is asked': async (lab) => { lab.pr('feat: one', file('one')); lab.forge.plant('deploy', { what: 'run-not-started', mode: 'group', later: true }); await lab.drive(); lab.forge.appear({ going: true }); return lab.drive(); },
  'remote-unreachable: the git remote cannot be reached when the landing is pushed': async (lab) => {
    lab.dates = { QUEUE_NETWORK_PAUSE_MS: '1' };
    lab.pr('feat: one', file('one'));
    const url = lab.sh(lab.driverDir, ['remote', 'get-url', 'origin']);
    const result = await lab.drive({ hooks: { beforeLand: () => { lab.sh(lab.driverDir, ['remote', 'set-url', 'origin', 'http://127.0.0.1:1/o/r.git']); } } });
    lab.sh(lab.driverDir, ['remote', 'set-url', 'origin', url]);
    return result;
  },
  'runner-lost: a report that is an empty file': async (lab) => { lab.pr('feat: one', file('one')); lab.forge.plant('validate', { what: 'report-unreadable' }); return lab.drive(); },
  'runner-lost: every run with a change on it, never the base alone': async (lab) => { for (const n of [1, 2, 3]) lab.pr(`feat: clean ${n}`, file(`c${n}`)); lab.forge.plant('validate', { what: 'runner-lost', when: (forge, about) => !about.control }); return lab.drive(); },
  'rule-unavailable: the risk rule cannot be run once a change is in a group': async (lab) => { lab.pr('feat: one', file('one')); lab.forge.plant('risk', { when: (forge) => forge.calls.validate.length > 0 }); return lab.drive(); },
  'rule-unavailable: the risk rule cannot be run at the door': async (lab) => { lab.pr('feat: one', file('one')); lab.forge.plant('risk', { times: 99 }); return lab.drive(); },
  'status-missing: a required check never reports': async (lab) => { const n = lab.pr('feat: one', file('one'), { checks: { gate: 'success' } }); lab.forge.prs.get(n).queuedAt = 1700000000000; return lab.drive({ clock: () => 1700000000000 + 121 * 60000 }); },
  'no verdict: checks cancelled, timed out and stale': async (lab) => { for (const word of ['cancelled', 'timed_out', 'stale']) lab.pr(`feat: ${word}`, file(word), { checks: { gate: word, selftest: 'success' } }); return lab.drive(); },
  'change: a red check': async (lab) => { lab.pr('feat: red', file('one'), red); return lab.drive(); },
  'change: a failed gate, alone, twice': async (lab) => { lab.pr('feat: broken', { ...file('one'), 'fault.json': '{"fault": "adopt-missing"}\n' }); return lab.drive(); },
  'change: the build says it is another commit': async (lab) => { lab.pr('feat: wrong', { ...file('one'), 'fault.json': '{"fault": "wrong-sha"}\n' }); return lab.drive(); },
  'change, by evidence: it ends its runner': async (lab) => { lab.pr('feat: dies', { ...file('one'), 'plant/dies-a': 'x\n' }); lab.pr('feat: clean', file('two')); return lab.drive(); },
  'change: not enough approvals': async (lab) => { lab.pr('feat: one', file('one'), { approvals: 0, tier: 1 }); return lab.drive(); },
  'pass: two clean changes': async (lab) => { lab.pr('feat: one', file('one')); lab.pr('feat: two', file('two')); return lab.drive(); },
};

// What the driver has done, as someone outside would find it: nothing about how often anything was asked.
const left = (lab, result, start) => ({
  ended: [result.state, result.reason || null],
  prs: [...lab.forge.prs.values()].map((pr) => [pr.number, lab.forge.state(pr.number), [...pr.labels].sort(), pr.comments.length]),
  log: lab.records().map((r) => [r.kind, r.reason || r.what || r.outcome || '', r.where || '', (r.prs || []).map((pr) => pr.number).join('+'), Boolean(r.ended), Boolean(r.untold)].join(':')),
  staging: lab.validations(),
  production: lab.deploys(),
  refs: [lab.main() === start ? 'main unmoved' : 'main moved', lab.tree(lab.main()) === lab.tree(lab.tag()) ? 'tag at main' : 'tag elsewhere', lab.forge.production.serving === lab.tag() ? 'serving the tag' : 'serving something else', lab.ref(REFS.halt) ? 'halted' : 'not halted'],
});

test('T50', 'conformance: for every failure class the stand-in forge and the real adapter over a stand-in GitHub leave the same thing behind', async (t) => {
  if (LANE.name !== 'main') { t.check('the real adapter is exercised in the main lane only', true); return; }
  let at = 0;
  for (const [name, script] of Object.entries(SCRIPTS)) {
    at++;
    const found = {};
    for (const adapter of ['fake', 'github']) {
      const lab = await Lab.make(WORK, `T50-${at}-${adapter}`, { fault: FAULT, adapter });
      const start = lab.main();
      let result;
      try { result = await script(lab); } catch (error) { result = { state: `died: ${error.message.split('\n')[0]}` }; }
      found[adapter] = left(lab, result, start);
    }
    for (const part of Object.keys(found.fake)) t.equal(`${name}: ${part}`, found.github[part], found.fake[part]);
  }
  // The failures of a rollout are not here: the real adapter cannot carry a rollout out at all (T56), so there
  // is nothing to compare. T70 plants each of them below the stand-in's own adapter, and fails if one that
  // is named has no script there.
  t.check('every named platform failure has a script', Object.keys(INFRA).filter((what) => what !== 'unclassified' && !INFRA[what].rollout).every((what) => Object.keys(SCRIPTS).some((name) => name.startsWith(`${what}:`))), Object.keys(INFRA).join(', '));
});

// ---- a rollout judged on telemetry (queue/rollout.mjs; docs/rollout-model.md). The lab lane's mock production
// has two slots; the build goes in beside what is served, and is compared with it over the same minutes. The
// answer is one of three: pass, fail, unknown. Each case plants one thing and names the state it must end in.
// A lane whose production cannot hold two builds refuses the setting: in the main lane that is all these cases
// say, through both ways in to the estate. A forge that cannot carry a rollout out (the real adapter, which is
// exercised in the main lane only) is refused by the driver: T56, step 3.

const ROLL = { ROLLOUT: 'telemetry' };
const ops = (lab) => lab.forge.calls.rollout.filter((call) => !call.failed).map((call) => call.op);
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
const lastRecord = (lab, kind) => [...lab.records()].reverse().find((r) => r.kind === kind);
const HELD = ['open', [LABEL.held]];

rolled('T56', 'a rollout: the build goes in beside what is served, a marker names its commit, traffic moves in steps, and at each step it is compared with the stable slot over the same minutes; the platform\'s bad hour is not the candidate\'s; a forge that cannot roll out is refused', async (t, lab, production) => {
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
  t.equal('1: each step passed', landed.rollout.steps.map((step) => [step.weight, step.verdict]), [[10, 'pass'], [50, 'pass']]);
  t.check('1: and each was a comparison: the stable slot had visits in the same window', landed.rollout.steps.every((step) => step.stable.visits > 0 && step.candidate.visits > 0), JSON.stringify(landed.rollout.steps));
  t.equal('1: production serves it, alone; the build that was stable is retired', [production.answer(), production.candidate, production.weight, production.retired], [lab.main(), null, 0, [before]]);
  invariants(t, lab);
  // 2. The platform has a bad hour: both slots answer more errors. A fixed threshold would blame the candidate.
  production.rig.incident = 0.1;
  lab.pr('feat: two, during an incident that is not its own', file('two'));
  result = await lab.drive({ env: ROLL });
  const during = lastRecord(lab, 'landed');
  t.equal('2: it lands all the same', [result.state, lab.forge.state(2)], ['idle', 'merged']);
  t.check('2: both slots were answering errors at about six times the usual rate, and the candidate was not worse than the stable slot', during.rollout.steps.every((step) => step.verdict === 'pass' && step.candidate.errors / step.candidate.visits > 0.1 && step.stable.errors / step.stable.visits > 0.1), JSON.stringify(during.rollout.steps));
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

rolled('T57', 'telemetry that cannot be read is unknown, not a no: the provider is asked again a bounded number of times, then nothing is promoted and nobody is blamed; traffic goes back, the run ends for the platform, and the change is still queued', async (t, lab, production) => {
  lab.pr('feat: one', file('one'));
  const before = lab.main();
  lab.forge.plant('telemetry', { times: 3 });
  let result = await lab.drive({ env: ROLL });
  t.equal('1: the run ends for the platform', [result.state, result.reason], ['infra', 'telemetry-unavailable']);
  t.equal('1: the provider was asked three times (once, and ASK_RETRIES more), and no more', fired(lab, 'telemetry'), 3);
  t.check('1: never promoted', !ops(lab).includes('promote') && lab.main() === before && lab.tag() === before);
  t.equal('1: #1 is where it was: not ejected, not set aside, not told anything', untouched(lab, 1), QUEUED);
  t.equal('1: the log', lab.kinds(), ['clear', 'intent', 'rolled-back:infra', 'infra']);
  const back = lastRecord(lab, 'rolled-back');
  t.equal('1: traffic went back the quick way, the record says the answer was unknown, and production serves what it served', [back.how, back.rollout.steps.at(-1).verdict, back.rollout.steps.at(-1).reason, production.answer()], ['shift', 'unknown', 'unreadable', before]);
  invariants(t, lab);
  // 2. A provider that fails once and then answers is asked again, and the rollout goes on.
  lab.forge.plant('telemetry');
  result = await lab.drive({ env: ROLL });
  t.equal('2: one failed read costs nothing: it lands', [result.state, lab.forge.state(1), fired(lab, 'telemetry')], ['idle', 'merged', 4]);
  invariants(t, lab);
  // 3. Readable at 10% and not at 50%: the candidate has half the traffic when the provider goes away.
  lab.pr('feat: two', file('two'));
  const main = lab.main();
  lab.forge.plant('telemetry', { times: 3, after: 1 });
  const from = ops(lab).length;
  result = await lab.drive({ env: ROLL });
  t.equal('3: the run ends for the platform, with the first step judged and the second not', [result.state, result.reason, opsSince(lab, from).filter((op) => op === 'weight').length], ['infra', 'telemetry-unavailable', 2]);
  t.equal('3: nothing landed, nobody is blamed, production is on the stable slot', [lab.main(), untouched(lab, 2), production.answer()], [main, QUEUED, main]);
  invariants(t, lab);
  // 4. The provider is back: the same change, rolled out from the start.
  result = await lab.drive({ env: ROLL });
  t.equal('4: it lands', [result.state, lab.forge.state(2)], ['idle', 'merged']);
  invariants(t, lab);
});

rolled('T58', 'telemetry that is not there is unknown too: no visits recorded for the candidate, or too few. Missing data never promotes and never blames; the step is given its minutes again a bounded number of times, and then the run ends for the platform with the change still queued', async (t, lab, production) => {
  lab.pr('feat: one', file('one'));
  const before = lab.main();
  // 1. The provider answers, and has nothing for the candidate.
  production.rig.missing = 'candidate';
  let result = await lab.drive({ env: ROLL });
  t.equal('1: the run ends for the platform, not for the change', [result.state, result.reason], ['infra', 'telemetry-inconclusive']);
  t.check('1: never promoted', !ops(lab).includes('promote') && lab.main() === before && lab.tag() === before);
  t.equal('1: the step was baked once and given its minutes again twice, and no more', ops(lab).filter((op) => op === 'bake').length, 3);
  t.equal('1: #1 is where it was: not ejected, not set aside, not told anything', untouched(lab, 1), QUEUED);
  t.equal('1: the log', lab.kinds(), ['clear', 'intent', 'rolled-back:infra', 'infra']);
  const back = lastRecord(lab, 'rolled-back');
  t.equal('1: the record says what was seen: unknown, no data, three times at 10%', back.rollout.steps.map((step) => [step.weight, step.verdict, step.reason, step.candidate.visits]), [[10, 'unknown', 'no-data', 0], [10, 'unknown', 'no-data', 0], [10, 'unknown', 'no-data', 0]]);
  t.check('1: and the infra record says so in words', lab.records().at(-1).detail.includes('no visits were recorded for candidate') && lab.records().at(-1).detail.includes('missing data is not a pass'), lab.records().at(-1).detail);
  t.equal('1: traffic is back on the stable slot', production.answer(), before);
  invariants(t, lab);
  // 2. The pipeline that carries the telemetry is repaired. Nobody has to clear anything: the next run rolls it out.
  production.rig = {};
  result = await lab.drive({ env: ROLL });
  t.equal('2: it lands', [result.state, lab.forge.state(1)], ['idle', 'merged']);
  invariants(t, lab);
  // 3. A quiet hour: a tenth of the visitors. Ten minutes at 10% is ninety visits after the warm-up; the step is
  //    given its minutes again until there are two hundred, which takes both of its extensions.
  production.rig.visits = 100;
  lab.pr('feat: two, in a quiet hour', file('two'));
  result = await lab.drive({ env: ROLL });
  t.equal('3: it lands', [result.state, lab.forge.state(2)], ['idle', 'merged']);
  t.equal('3: after its extensions: a wait needs data points, not only minutes', lastRecord(lab, 'landed').rollout.steps.map((step) => [step.weight, step.verdict, step.reason, step.candidate.visits]), [[10, 'unknown', 'below-minimum', 90], [10, 'unknown', 'below-minimum', 190], [10, 'pass', 'not-worse', 290], [50, 'pass', 'not-worse', 790]]);
  invariants(t, lab);
  // 4. Almost nobody visits. The extensions run out: unknown, so the platform's, and the change keeps its place.
  production.rig.visits = 10;
  lab.pr('feat: three, with nobody about', file('three'));
  const main = lab.main();
  result = await lab.drive({ env: ROLL });
  t.equal('4: the run ends for the platform; nothing promoted, nobody blamed', [result.state, result.reason, lab.main(), untouched(lab, 3)], ['infra', 'telemetry-inconclusive', main, QUEUED]);
  t.equal('4: for too few visits', lastRecord(lab, 'rolled-back').rollout.steps.map((step) => step.reason), ['below-minimum', 'below-minimum', 'below-minimum']);
  invariants(t, lab);
});

rolled('T59', 'the candidate\'s error rate is worse than the stable slot\'s over the same minutes: a fail, and a verdict. Traffic goes back the quick way, as a step with its own record and duration, and the change is ejected without a retry; in a group, only the one that does it', async (t, lab, production) => {
  lab.pr('feat: answers one visit in five with an error', { ...file('bad'), 'plant/errors-1': '0.2\n' });
  const before = lab.main();
  let result = await lab.drive({ env: ROLL });
  t.equal('1: the queue goes on', result.state, 'idle');
  t.equal('1: ejected as a production verdict, not retried', [lab.labels(1), lab.validations(), lab.kinds()], [[LABEL.ejected], ['1'], ['clear', 'intent', 'rolled-back:production', 'ejected:production']]);
  t.check('1: told what was seen', lab.comments(1).includes('its rollout was stopped') && lab.comments(1).includes('error rate is') && lab.comments(1).includes('over the same minutes'), lab.comments(1));
  t.equal('1: stopped at the first step: it never had more than a tenth of the traffic', ops(lab).filter((op) => op === 'weight').length, 1);
  const back = lastRecord(lab, 'rolled-back');
  t.equal('1: the rollback is a step of its own, with its own record: the quick way, one minute, and it does not restore data', [back.how, back.took_minutes, back.data, back.to, typeof back.deploy_run], ['shift', 1, 'not restored', before, 'string']);
  t.equal('1: and the record carries the verdict', [back.rollout.steps.at(-1).verdict, back.rollout.steps.at(-1).metric], ['fail', 'technical']);
  t.equal('1: production serves what it served', [production.answer(), lab.main(), lab.tag()], [before, before, before]);
  invariants(t, lab);
  // 2. In a group of two the rollout fails, the group is split, and each half is rolled out alone.
  lab.pr('feat: clean', file('clean'));
  lab.pr('feat: errors again', { ...file('bad2'), 'plant/errors-2': '0.2\n' });
  result = await lab.drive({ env: ROLL });
  t.equal('2: the clean one lands, the other is ejected', [lab.forge.state(2), lab.labels(3), lab.validations().slice(1)], ['merged', [LABEL.ejected], ['2+3', '2', '3']]);
  t.equal('2: the log: three rollbacks and two ejections, and the breaker (which counts ejections for a verdict, once each) is untouched', lab.kinds().slice(4), ['intent', 'rolled-back:production', 'split', 'intent', 'landed', 'intent', 'rolled-back:production', 'ejected:production']);
  invariants(t, lab);
});

rolled('T60', 'only the business metric is worse (adoption requests per visit): a fail, but not one a gate should act on alone. A group that gets the answer is split first, whatever the setting. By default the one change it is about is set aside for a person and the queue goes on; with ROLLOUT_HOLD=halt the queue stops for that one change instead', async (t, lab, production) => {
  // 1. A group of two: one is worse on the business metric, the other is clean.
  lab.pr('feat: half as many visitors ask to adopt', { ...file('dull'), 'plant/adoptions-1': '0.05\n' });
  lab.pr('feat: clean, in the same group', file('clean'));
  const before = lab.main();
  let result = await lab.drive({ env: ROLL });
  t.equal('1: the group was rolled out, split, and each half rolled out alone', lab.validations(), ['1+2', '1', '2']);
  t.equal('1: the queue went on: not halted, and the clean change landed in the same run', [result.state, lab.forge.state(2), lab.labels(2)], ['idle', 'merged', [LABEL.landed]]);
  t.equal('1: #1 is set aside: open, out of the queue, under its own label', [lab.forge.state(1), lab.labels(1)], HELD);
  t.equal('1: the log', lab.kinds(), ['clear', 'intent', 'rolled-back:held', 'split', 'intent', 'rolled-back:held', 'ejected:held', 'intent', 'landed']);
  const out = lastRecord(lab, 'ejected');
  const alone = lab.records().filter((r) => r.kind === 'rolled-back')[1].rollout.steps;
  t.equal('1: on a verdict read from telemetry, on the business metric, at the first step, with no extension', [out.by, out.metric, alone.at(-1).verdict, alone.at(-1).metric, alone.at(-1).reason, alone.length], ['telemetry', 'business', 'fail', 'business', 'adoptions', 1]);
  t.check('1: its error rate was not worse', alone.at(-1).z.errors < 2, JSON.stringify(alone.at(-1).z));
  t.check('1: it is told what was seen, that nothing landed, that the queue went on, and what it takes to come back', ['Set aside for a person', 'adoption requests per visit are', 'the queue has gone on without it', 'Adding `queue` again on its own is refused'].every((words) => lab.comments(1).includes(words)), lab.comments(1));
  t.check('1: nothing of #1 is on main', !lab.has(lab.main(), 'files/dull.txt') && lab.has(lab.main(), 'files/clean.txt') && lab.main() !== before);
  invariants(t, lab);
  // 2. ROLLOUT_HOLD=halt, and again a group of two. The group is split all the same: the halt is for the one
  //    change the answer is about, and names it.
  const halting = { ...ROLL, ROLLOUT_HOLD: 'halt' };
  lab.pr('feat: dull again', { ...file('dull2'), 'plant/adoptions-3': '0.05\n' });
  lab.pr('feat: clean, in that group', file('clean2'));
  const main = lab.main();
  const seen = lab.validations().length;
  result = await lab.drive({ env: halting });
  t.equal('2: halted, for a person', [result.state, result.reason], ['halted', 'rollout-held']);
  t.equal('2: after the group was split: the halt is for #3 alone', [lab.validations().slice(seen), lab.kinds().slice(-6)], [['3+4', '3'], ['intent', 'rolled-back:held', 'split', 'intent', 'rolled-back:held', 'halt:rollout-held']]);
  t.check('2: and names it, not the change that was in its group', lastRecord(lab, 'halt').detail.includes('the rollout of #3 ') && !lastRecord(lab, 'halt').detail.includes('#4'), lastRecord(lab, 'halt').detail);
  t.equal('2: neither promoted nor ejected; the other change waits', [lab.main(), untouched(lab, 3), untouched(lab, 4)], [main, QUEUED, QUEUED]);
  t.equal('2: traffic is back on the stable slot', production.answer(), main);
  invariants(t, lab, { halted: 'rollout-held' });
  // 3. Whoever may clear the lane decides: here the change stays out. The label comes off, then the clear.
  await lab.forge.label(3, { remove: [LABEL.queue] });
  await lab.driver({ env: halting }).clear('adoption rate reviewed: the change stays out for now', 'owner');
  result = await lab.drive({ env: halting });
  t.equal('3: the one that waited lands; the held one is open, with no outcome label and no comment from the queue', [result.state, lab.forge.state(4), untouched(lab, 3)], ['idle', 'merged', ['open', [], '']]);
  invariants(t, lab);
});

rolled('T61', 'the deployment marker: with none for the candidate, or one that names another commit, there is nothing to judge. No traffic is moved, no telemetry is read, nothing is promoted and nobody is blamed', async (t, lab, production) => {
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

rolled('T62', 'verification traffic is labelled where it is sent and reported apart, so the candidate is not judged on the pipeline\'s own probes. With the label, how much of it there is does not matter. Without it the probes are among the visitors, and the driver knows it sent them: the answer is unknown, whether they are few or many, and no change is set aside for the pipeline\'s own traffic', async (t, lab, production) => {
  // The rates are read over every minute since the marker plus the warm-up: nine minutes at 10% of a thousand
  // visitors a minute, then ten more at 50%.
  const ORGANIC = [900, 5900];
  // 1. Labelled, and a great deal of it: five thousand requests a verification, several times the visitors.
  production.rig = { probes: 5000 };
  lab.pr('feat: one', file('one'));
  let result = await lab.drive({ env: ROLL });
  let steps = lastRecord(lab, 'landed').rollout.steps;
  t.equal('1: it lands', [result.state, lab.forge.state(1)], ['idle', 'merged']);
  t.equal('1: the visits the candidate is judged on are its visitors, exactly, and the probes are counted apart', [steps.map((step) => step.candidate.visits), steps.map((step) => step.candidate.synthetic_visits)], [ORGANIC, [5000, 10000]]);
  t.check('1: every verification was sent with its label', lab.forge.calls.rollout.filter((call) => call.op === 'probe').every((call) => call.labelled));
  invariants(t, lab);
  // 2. The header is dropped somewhere between the probe and the provider, and there are few probes: ten a
  //    verification. Until 2026-12-27 this landed, judged on visitors who were not there, and nobody saw.
  production.rig = { dropLabel: true, probes: 10 };
  lab.pr('feat: two, as clean as one', file('two'));
  const before = lab.main();
  result = await lab.drive({ env: ROLL });
  steps = lastRecord(lab, 'rolled-back').rollout.steps;
  t.equal('2: nothing is promoted and nobody is blamed: the answer is unknown', [result.state, result.reason, steps.map((step) => [step.verdict, step.reason]).at(0), untouched(lab, 2), lab.main()], ['infra', 'telemetry-inconclusive', ['unknown', 'probes-uncounted'], QUEUED, before]);
  t.equal('2: the counts are wrong by exactly the probes, and none is counted apart', [steps[0].candidate.visits, steps[0].candidate.synthetic_visits], [ORGANIC[0] + 10, 0]);
  invariants(t, lab);
  // 3. The same, with four hundred probes a verification. Until 2026-12-27 this set a clean change aside on the
  //    business metric: four hundred visitors who never adopt. It is the same unknown as with ten.
  production.rig = { dropLabel: true, probes: 400 };
  result = await lab.drive({ env: ROLL });
  steps = lastRecord(lab, 'rolled-back').rollout.steps;
  t.equal('3: unknown again: not set aside, not ejected, still queued', [result.state, result.reason, steps.map((step) => [step.verdict, step.reason]).at(0), untouched(lab, 2), lab.kinds().filter((kind) => kind.startsWith('ejected'))], ['infra', 'telemetry-inconclusive', ['unknown', 'probes-uncounted'], QUEUED, []]);
  t.equal('3: four hundred probes among the visitors, none counted apart', [steps[0].candidate.visits, steps[0].candidate.synthetic_visits], [ORGANIC[0] + 400, 0]);
  t.equal('3: nothing landed', lab.main(), before);
  invariants(t, lab);
  // 4. The label arrives again, and the change lands as the first did.
  production.rig = { probes: 400 };
  result = await lab.drive({ env: ROLL });
  t.equal('4: it lands, judged on its visitors', [result.state, lab.forge.state(2), lastRecord(lab, 'landed').rollout.steps.map((step) => step.candidate.visits)], ['idle', 'merged', ORGANIC]);
  invariants(t, lab);
});

rolled('T63', 'the rollback is a step that can fail, and there are two ways back: if it cannot be carried out production is in doubt and the log says so, and the next run puts it back; once the candidate was promoted the quick way is gone and the way back is a deployment', async (t, lab, production) => {
  const env = { ...ROLL, INFRA_LIMIT: '9' };
  lab.pr('feat: answers one visit in five with an error', { ...file('bad'), 'plant/errors-1': '0.2\n' });
  const before = lab.main();
  // 1. The verdict is in, and the traffic cannot be moved back, however often the router is asked.
  lab.forge.plant('abandon', { times: 3 });
  let result = await lab.drive({ env });
  t.equal('1: the run ends for the platform, at the rollback', [result.state, result.reason, lab.records().at(-1).where, fired(lab, 'abandon')], ['infra', 'forge-unavailable', 'rollback', 3]);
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

const schemaOf = (production) => production.schema.map((migration) => migration.id);

rolled('T64', 'migrations: one with a down is taken back out by the rollback, and what was written meanwhile stays written; it stays in the schema through a run that deploys whole; a change that carries one with NO down is not rolled out at all: it is refused at admission, from its own tree, before staging', async (t, lab, production) => {
  // 1. An expand migration, and a build that answers errors.
  lab.pr('feat: a new column, and errors', { ...file('bad'), 'plant/migration-m1': '{"kind": "expand"}\n', 'plant/errors-1': '0.2\n' });
  const before = lab.main();
  const rows = production.rows;
  let result = await lab.drive({ env: ROLL });
  const back = lastRecord(lab, 'rolled-back');
  t.equal('1: a verdict: rolled back and ejected', [result.state, lab.labels(1), lab.kinds().slice(-2)], ['idle', [LABEL.ejected], ['rolled-back:production', 'ejected:production']]);
  t.equal('1: the rollback ran the down, and the schema is what it was', [back.migrations_down, schemaOf(production)], [['m1'], []]);
  t.check('1: it restored code, not data: what visitors wrote while the candidate had traffic is still written', production.rows > rows && back.data === 'not restored', `${rows} -> ${production.rows}`);
  t.equal('1: production serves what it served', production.answer(), before);
  invariants(t, lab);
  // 2. The same kind of migration in a build that is fine: it lands, and the migration stays.
  lab.pr('feat: a new column', { ...file('good'), 'plant/migration-m2': '{"kind": "expand"}\n' });
  result = await lab.drive({ env: ROLL });
  t.equal('2: it lands with its migration', [result.state, lab.forge.state(2), schemaOf(production), lastRecord(lab, 'landed').rollout.migrations], ['idle', 'merged', ['m2'], ['m2']]);
  invariants(t, lab);
  // 3. A run that was not asked for a rollout deploys the next change whole. Its tree carries the migration
  //    that landed, so the deployment is forward: the migration stays, and the stable build can serve.
  lab.pr('feat: something else, deployed whole', file('whole'));
  result = await lab.drive();
  t.equal('3: it lands; the schema still has the migration; nothing is broken', [result.state, lab.forge.state(3), schemaOf(production), production.broken], ['idle', 'merged', ['m2'], '']);
  invariants(t, lab);
  // 4. And the rollout after that still has a quick way back.
  lab.pr('feat: errors', { ...file('bad2'), 'plant/errors-4': '0.2\n' });
  result = await lab.drive({ env: ROLL });
  t.equal('4: a verdict, rolled back the quick way, the migration that landed untouched', [lab.labels(4), lastRecord(lab, 'rolled-back').how, lastRecord(lab, 'rolled-back').migrations_down, schemaOf(production), production.broken], [[LABEL.ejected], 'shift', [], ['m2'], '']);
  invariants(t, lab);
  // 5. A contract migration (a column dropped: it has no down), in a build that is otherwise fine; a migration
  //    whose declaration cannot be read; and a clean change behind them.
  const main = lab.main();
  const dropped = lab.pr('feat: the old column dropped', { ...file('contract'), 'plant/migration-m3': '{"kind": "contract"}\n' });
  const unread = lab.pr('feat: a migration that does not say what it is', { ...file('unread'), 'plant/migration-m4': 'expand, probably\n' });
  const clean = lab.pr('feat: clean', file('clean'));
  const seen = lab.validations().length;
  result = await lab.drive({ env: ROLL });
  t.equal('5: neither was staged, placed or rolled out; the clean change behind them landed', [result.state, lab.validations().slice(seen), lab.forge.state(clean), schemaOf(production)], ['idle', [String(clean)], 'merged', ['m2']]);
  t.equal('5: each is out of the queue, for a person to land, with a reason of its own in the log', [lab.labels(dropped), lab.labels(unread), lab.kinds().filter((kind) => kind === 'ejected:contract-migration').length, lab.records().filter((r) => r.reason === 'contract-migration').map((r) => r.migrations)], [[LABEL.needsOwner], [LABEL.needsOwner], 2, [['m3'], ['m4']]]);
  t.check('5: and is told what it is, why, and what a person does', ['a migration with no down (`m3`)', 'removes that way back the moment it is applied', 'A person lands it by hand', 'or split it'].every((words) => lab.comments(dropped).includes(words)), lab.comments(dropped));
  t.check('5: nothing of either is on main, and nothing halted', !lab.has(lab.main(), 'files/contract.txt') && !lab.has(lab.main(), 'files/unread.txt') && lab.main() !== main);
  t.check('5: a refusal for what a change is, not for what a gate said, is not in the breaker\'s count', !lab.kinds().includes('breaker-trip'));
  invariants(t, lab);
  // 6. With no rollout asked for, the same change is deployed whole, as it always was: the rule is the rollout's.
  lab.forge.relabel(dropped);
  result = await lab.drive();
  t.equal('6: deployed whole, it lands, and its migration is applied', [result.state, lab.forge.state(dropped), schemaOf(production)], ['idle', 'merged', ['m2', 'm3']]);
  invariants(t, lab);
});

rolled('T65', 'three values and the circuit breaker: telemetry that is unknown three runs in a row leaves the breaker untouched (a rollback counts nothing, and nobody was ejected); a change set aside on a telemetry verdict counts once, like any ejection for a verdict', async (t, lab, production) => {
  const env = { ...ROLL, INFRA_LIMIT: '9', BREAKER_THRESHOLD: '1' };
  lab.pr('feat: one', file('one'));
  const before = lab.main();
  // 1. Three runs one after another end on telemetry nobody could read.
  for (let run = 1; run <= 3; run++) {
    lab.forge.plant('telemetry', { times: 3 });
    const result = await lab.drive({ env });
    t.equal(`1: run ${run} ends for the platform`, [result.state, result.reason], ['infra', 'telemetry-unavailable']);
  }
  t.equal('1: three rollbacks, no ejection, no trip; #1 is where it was', [lab.kinds().filter((kind) => kind === 'rolled-back:infra').length, lab.kinds().filter((kind) => kind.startsWith('ejected') || kind.startsWith('breaker')), untouched(lab, 1), lab.main()], [3, [], QUEUED, before]);
  invariants(t, lab);
  // 2. The provider is back, and two more changes are queued: the breaker being untouched, they go as one group.
  lab.pr('feat: two', file('two'));
  lab.pr('feat: three', file('three'));
  let seen = lab.validations().length;
  let result = await lab.drive({ env });
  t.equal('2: one group of three, landed', [result.state, lab.validations().slice(seen), [1, 2, 3].map((n) => lab.forge.state(n))], ['idle', ['1+2+3'], ['merged', 'merged', 'merged']]);
  invariants(t, lab);
  // 3. Two changes that are each worse on the business metric: each is set aside, and each counts once.
  lab.pr('feat: dull', { ...file('dull'), 'plant/adoptions-4': '0.05\n' });
  lab.pr('feat: dull too', { ...file('dull2'), 'plant/adoptions-5': '0.05\n' });
  result = await lab.drive({ env });
  t.equal('3: both set aside; the queue did not halt', [result.state, [lab.forge.state(4), lab.labels(4)], [lab.forge.state(5), lab.labels(5)]], ['idle', HELD, HELD]);
  const trip = lastRecord(lab, 'breaker-trip');
  t.equal('3: the breaker counted two, the two ejections, and none of the six rollbacks; over its threshold of one, it tripped', [trip?.count, lab.kinds().filter((kind) => kind.startsWith('rolled-back')).length, lab.kinds().filter((kind) => kind === 'breaker-trip').length], [2, 6, 1]);
  invariants(t, lab);
  // 4. Tripped, it does what it always does, which is not to stop: groups of one.
  lab.pr('feat: six', file('six'));
  lab.pr('feat: seven', file('seven'));
  seen = lab.validations().length;
  result = await lab.drive({ env });
  t.equal('4: one at a time, and both land', [result.state, lab.validations().slice(seen), lab.forge.state(6), lab.forge.state(7)], ['idle', ['6', '7'], 'merged', 'merged']);
  invariants(t, lab);
});

rolled('T66', 'a slot holds a migration with no down that the queue did not see go in: the way back is refused by name instead of deploying over a schema the old build cannot use, a reset is refused too, and the instruction the halt prints can be followed to the end', async (t, lab, production) => {
  // The queue refuses such a change at admission (T64), so nothing it does leads here. This driver is told to
  // look for migrations where there are none, which stands for anything that puts one in a slot unseen.
  const blind = { ...ROLL, ROLLOUT_MIGRATIONS: 'elsewhere/' };
  lab.pr('feat: the old column dropped, and errors', { ...file('worse'), 'plant/migration-m3': '{"kind": "contract"}\n', 'plant/errors-1': '0.2\n' });
  const main = lab.main();
  let result = await lab.drive({ env: blind });
  t.equal('1: halted, by name', [result.state, result.reason], ['halted', 'roll-forward-only']);
  t.check('1: nothing was rolled back, and nothing says it was', lab.kinds().slice(-2).join(' ') === 'intent halt:roll-forward-only' && !ops(lab).includes('abandon'), `${lab.kinds().slice(-3)} ${ops(lab)}`);
  t.equal('1: traffic is where it was, and the migration is applied', [production.weight, schemaOf(production)], [10, ['m3']]);
  t.check('1: the stable build cannot serve that schema: going back to it was never an answer', production.broken.includes('m3'), production.broken);
  t.equal('1: main did not move, and the change is not ejected with a comment that says production was rolled back', [lab.main(), untouched(lab, 1)], [main, QUEUED]);
  const halt = lastRecord(lab, 'halt').detail;
  t.check('1: the halt names the migration and says what a person does, in order', ['m3', 'take `queue` off #1', 'land on `lab`', '-f mode=sync', '-f action=clear', 'A reset is refused'].every((words) => halt.includes(words)), halt);
  invariants(t, lab, { halted: 'roll-forward-only', servingUnknown: true });
  // 2. What it says is refused, is.
  const was = lab.snapshot(LANE);
  let refused = '';
  await lab.driver({ env: ROLL }).reset('put the lane back', 'owner').catch((error) => { refused = error.message; });
  t.check('2: a reset is refused, with the migration named', refused.includes('not reset') && refused.includes('m3'), refused);
  refused = '';
  await lab.driver({ env: ROLL }).clear('try to clear as it stands', 'owner').catch((error) => { refused = error.message; });
  t.check('2: so is a clear while production and the lane disagree', refused.includes('not cleared'), refused);
  t.equal('2: and neither moved anything', lab.snapshot(LANE), was);
  // 3. What it says to do, done: the label off; a commit by hand that carries the migration and serves; that
  //    commit deployed; then the clear.
  await lab.forge.label(1, { remove: [LABEL.queue] });
  const fixed = lab.outside({ ...file('worse'), 'plant/migration-m3': '{"kind": "contract"}\n' }, 'fix: the old column dropped, and the code that read it', { lane: LANE });
  const stale = await lab.forge.deploy({ sha: main, mode: 'sync', lane: LANE });
  t.equal('3: a sync of anything but the lane\'s head is refused, and moves nothing', [stale.ok, production.weight, schemaOf(production)], [false, 10, ['m3']]);
  const deployed = await lab.forge.deploy({ sha: fixed, mode: 'sync', lane: LANE });
  const cleared = await lab.driver({ env: ROLL }).clear('the fix carries m3 and is deployed', 'owner');
  t.equal('3: every step succeeded', [deployed.ok, cleared.kind, cleared.halted_for], [true, 'clear', 'roll-forward-only']);
  t.equal('3: production serves the fix, alone, on a schema it can use', [production.answer(), production.candidate, production.weight, schemaOf(production), production.broken], [fixed, null, 0, ['m3'], '']);
  t.equal('3: main, the tag and production agree, and the halt is gone', [lab.main(), lab.tag(), lab.ref(REFS.halt)], [fixed, fixed, null]);
  // 4. And the queue runs again. (The halted run's group ref is swept by the next run, as after any halt.)
  lab.pr('feat: clean', file('clean'));
  result = await lab.drive({ env: ROLL });
  t.equal('4: the next change is rolled out and lands', [result.state, lab.forge.state(2)], ['idle', 'merged']);
  invariants(t, lab);
});

rolled('T67', 'an answer is read before it is believed: a count that is missing, or is not a number of visits, is unknown on either slot, never zero; and a stable slot that is itself failing is no measure. None of it promotes and none of it blames', async (t, lab, production) => {
  const env = { ...ROLL, INFRA_LIMIT: '99' };
  const unknownFor = async (label, rig, reason, queued) => {
    production.rig = rig;
    const main = lab.main();
    const from = lab.records().length;
    const result = await lab.drive({ env });
    const steps = lab.records().slice(from).find((r) => r.kind === 'rolled-back')?.rollout?.steps || [];
    t.equal(`${label}: unknown, three times, and the run ends for the platform`, [result.state, result.reason, steps.map((step) => [step.verdict, step.reason])], ['infra', 'telemetry-inconclusive', [['unknown', reason], ['unknown', reason], ['unknown', reason]]]);
    t.equal(`${label}: nothing promoted, nobody blamed, traffic not left split`, [lab.main(), queued.map((n) => untouched(lab, n)), production.answer()], [main, queued.map(() => QUEUED), main]);
    invariants(t, lab);
  };
  lab.pr('feat: one', file('one'));
  // 1. The provider's visits for the candidate are not a number.
  await unknownFor('1: visits NaN', { corrupt: { slot: 'candidate', field: 'visits', value: NaN } }, 'malformed', [1]);
  t.check('1: and the record says which count, of which slot', lab.records().at(-1).detail.includes('the answer for the candidate slot has visits'), lab.records().at(-1).detail);
  // 2. The stable slot's answer has no errors. Read as zero, a healthy candidate would be worse than it.
  await unknownFor('2: the stable slot has no errors field', { corrupt: { slot: 'stable', field: 'errors' } }, 'malformed', [1]);
  // 3. A count that cannot be: more adoption requests than visits; a negative number; a number as text.
  await unknownFor('3: more adoptions than visits', { corrupt: { slot: 'candidate', field: 'adoptions', value: 1e9 } }, 'malformed', [1]);
  await unknownFor('3: negative errors', { corrupt: { slot: 'stable', field: 'errors', value: -5 } }, 'malformed', [1]);
  await unknownFor('3: a count as text', { corrupt: { slot: 'candidate', field: 'visits', value: '900' } }, 'malformed', [1]);
  // 4. A change that answers one visit in five with an error, and a provider that leaves the candidate's errors
  //    out. Read as zero it would pass its first step.
  lab.pr('feat: answers one visit in five with an error', { ...file('bad'), 'plant/errors-2': '0.2\n' });
  await unknownFor('4: the candidate has no errors field', { corrupt: { slot: 'candidate', field: 'errors' } }, 'malformed', [1, 2]);
  // 5. The floor. Every visit to either slot is an error: the two rates are the same, and that is not a pass.
  await unknownFor('5: 100% against 100%', { errors: { stable: 1, candidate: 1 } }, 'stable-unhealthy', [1, 2]);
  // 6. The stable slot fails every visit and the candidate most of them: better than broken is not a pass either.
  await unknownFor('6: 60% against 100%', { errors: { stable: 1, candidate: 0.6 } }, 'stable-unhealthy', [1, 2]);
  // 7. The provider answers properly again: the group is judged on what it does.
  production.rig = {};
  const result = await lab.drive({ env });
  t.equal('7: the clean change lands and the other is ejected on its error rate', [result.state, lab.forge.state(1), lab.labels(2)], ['idle', 'merged', [LABEL.ejected]]);
  invariants(t, lab);
});

rolled('T68', 'nothing that goes wrong in the middle of a rollout leaves traffic split with nobody looking: a throw, a run told to stop, and a rollout that takes too long each put traffic back, blame nobody, and end the run in a recorded state', async (t, lab, production) => {
  const env = { ...ROLL, INFRA_LIMIT: '99' };
  lab.pr('feat: one', file('one'));
  const before = lab.main();
  const putBack = (label) => {
    t.equal(`${label}: traffic is back on the stable slot, nothing landed, nobody is blamed`, [production.answer(), production.candidate, production.weight, lab.main(), untouched(lab, 1)], [before, null, 0, before, QUEUED]);
    t.equal(`${label}: the log`, lab.kinds().slice(-3), ['intent', 'rolled-back:infra', 'infra']);
    invariants(t, lab);
  };
  // 1. Something throws while the candidate has a tenth of the traffic.
  lab.forge.hooks.onBake = () => { throw new TypeError('a client of the provider fell over'); };
  let result = await lab.drive({ env });
  t.equal('1: the run ends recorded, as the platform\'s', [result.state, result.reason], ['infra', 'unclassified']);
  t.check('1: and says what was thrown', lab.records().at(-1).detail.includes('threw') && lab.records().at(-1).detail.includes('a client of the provider fell over'), lab.records().at(-1).detail);
  putBack('1');
  // 2. The run is told to stop (the job is cancelled) during the same minutes.
  const driver = lab.driver({ env });
  lab.forge.hooks.onBake = () => driver.cancel('SIGTERM');
  result = await driver.run();
  t.equal('2: it stops at its next look', [result.state, result.reason], ['infra', 'run-cancelled']);
  putBack('2');
  // 3. The clock runs away: fifty minutes pass at every look, and a rollout may take a hundred and twenty.
  delete lab.forge.hooks.onBake;
  let now = 1700000000000;
  const from = ops(lab).length;
  result = await lab.drive({ env, clock: () => (now += 50 * 60000) });
  t.equal('3: it is stopped before its second step', [result.state, result.reason, opsSince(lab, from).filter((op) => op === 'weight').length], ['infra', 'rollout-timeout', 1]);
  putBack('3');
  // 4. With none of that, the same change lands.
  result = await lab.drive({ env });
  t.equal('4: it lands', [result.state, lab.forge.state(1)], ['idle', 'merged']);
  invariants(t, lab);
});

rolled('T69', 'verification of the candidate: only the build this run placed, saying it is another commit, is a verdict. Nobody answering, or the stable slot answering, says nothing about the change', async (t, lab, production) => {
  const env = { ...ROLL, INFRA_LIMIT: '99' };
  lab.pr('feat: one', file('one'));
  const before = lab.main();
  for (const [how, words] of [['gone', 'gave verification no answer'], ['stable', 'not by the build this run placed']]) {
    production.rig = { probe: how };
    const result = await lab.drive({ env });
    t.equal(`${how}: the run ends for the platform`, [result.state, result.reason], ['infra', 'deploy-unconfirmed']);
    t.check(`${how}: and says who answered`, lab.records().at(-1).detail.includes(words), lab.records().at(-1).detail);
    t.equal(`${how}: #1 is where it was; production is on the stable slot`, [untouched(lab, 1), production.answer(), lab.main()], [QUEUED, before, before]);
    invariants(t, lab);
  }
  // The build itself says it is another commit: that is the candidate this run placed, answering wrongly.
  production.rig = {};
  lab.pr('feat: a build that says it is another commit', { ...file('wrong'), 'fault.json': '{"fault": "wrong-sha"}\n' });
  const result = await lab.drive({ env });
  t.equal('a verdict: the group is split, the clean change lands, the other is ejected', [result.state, lab.forge.state(1), lab.labels(2)], ['idle', 'merged', [LABEL.ejected]]);
  t.check('and it is told what the candidate answered', lab.comments(2).includes('the candidate answered verification with 0000000-not-'), lab.comments(2));
  invariants(t, lab);
});

rolled('T70', 'every call a rollout makes can fail as the platform, before or after doing its work: each time production is put back or the log says it is in doubt, nobody is blamed, and the next run lands the change. And every failure a rollout has by name is reached', async (t) => {
  const env = { ...ROLL, INFRA_LIMIT: '99' };
  const promoted = (forge) => forge.calls.rollout.some((call) => call.op === 'promote' && !call.failed);
  // name: [what is planted, the reason the run must end with, production is left in doubt]
  const SCRIPTS = {
    'candidate: cannot be placed': [(lab) => lab.forge.plant('candidate'), 'forge-unavailable'],
    'candidate: placed, and the answer is lost': [(lab) => lab.forge.plant('candidate', { applied: true }), 'forge-unavailable'],
    'markers: cannot be read': [(lab) => lab.forge.plant('markers', { times: 3 }), 'forge-unavailable'],
    'probe: cannot be run': [(lab) => lab.forge.plant('probe'), 'forge-unavailable'],
    'weight: cannot be set': [(lab) => lab.forge.plant('weight', { times: 3 }), 'forge-unavailable'],
    'weight: set, and the answer is lost each time': [(lab) => lab.forge.plant('weight', { times: 3, applied: true }), 'forge-unavailable'],
    'promote: cannot be done': [(lab) => lab.forge.plant('promote'), 'forge-unavailable'],
    'promote: done, and the answer is lost': [(lab) => lab.forge.plant('promote', { applied: true }), 'forge-unavailable'],
    'the read after promotion: nobody answers': [(lab) => lab.forge.plant('productionServing', { when: promoted }), 'observation-unavailable'],
    // The door asks the slots too, before anything is placed, so this one is planted once the first bake is over: the next to ask is the way back.
    'slots: cannot be read on the way back': [(lab) => { lab.forge.plant('telemetry', { times: 3 }); lab.forge.hooks.onBake = () => { lab.forge.hooks.onBake = null; lab.forge.plant('slots', { times: 3 }); }; }, 'forge-unavailable', true],
    'abandon: cannot be done': [(lab) => { lab.forge.plant('telemetry', { times: 3 }); lab.forge.plant('abandon', { times: 3 }); }, 'forge-unavailable', true],
    'telemetry: cannot be read': [(lab) => lab.forge.plant('telemetry', { times: 3 }), 'telemetry-unavailable'],
    'telemetry: nothing for the candidate': [(lab) => { lab.forge.production.rig = { missing: 'candidate' }; }, 'telemetry-inconclusive'],
    'marker: none': [(lab) => { lab.forge.production.rig = { marker: 'missing' }; }, 'marker-missing'],
    'the run is told to stop': [(lab) => { lab.stop = true; }, 'run-cancelled'],
    'the rollout takes too long': [(lab) => { let now = 1700000000000; lab.clock = () => (now += 50 * 60000); }, 'rollout-timeout'],
  };
  const reached = new Set();
  let at = 0;
  for (const [name, [plant, reason, doubt]] of Object.entries(SCRIPTS)) {
    const lab = await Lab.make(WORK, `T70-${++at}`, { fault: FAULT });
    const production = lab.forge.production;
    lab.pr('feat: one', file('one'));
    const before = lab.main();
    plant(lab);
    const driver = lab.driver({ env, ...(lab.clock ? { clock: lab.clock } : {}) });
    if (lab.stop) lab.forge.hooks.onBake = () => driver.cancel('SIGTERM');
    let result = await driver.run();
    reached.add(result.reason);
    t.equal(`${name}: the run ends for the platform`, [result.state, result.reason], ['infra', reason]);
    t.equal(`${name}: nothing landed and nobody is blamed`, [lab.main(), lab.tag(), untouched(lab, 1)], [before, before, QUEUED]);
    if (doubt) invariants(t, lab, { inDoubt: true });
    else {
      t.equal(`${name}: production is back on the stable slot, alone`, [production.answer(), production.candidate, production.weight], [before, null, 0]);
      invariants(t, lab);
    }
    // Whatever it was is over: the next run puts production back if it has to, and lands the change.
    lab.forge.infra = [];
    production.rig = {};
    delete lab.forge.hooks.onBake;
    result = await lab.drive({ env });
    t.equal(`${name}: the next run lands it`, [result.state, lab.forge.state(1), production.answer() === lab.main(), production.candidate], ['idle', 'merged', true, null]);
    invariants(t, lab);
  }
  const named = Object.keys(INFRA).filter((what) => INFRA[what].rollout).sort();
  t.equal('every failure a rollout has by name was reached by a script above', named.filter((what) => reached.has(what)), named);
});

rolled('T71', 'a production left split is put back the rollout\'s way whatever the next run was asked for: a run with no ROLLOUT finds the candidate, moves the traffic back and takes its migration out, and does not deploy whole over it', async (t, lab, production) => {
  lab.pr('feat: a new column', { ...file('good'), 'plant/migration-m1': '{"kind": "expand"}\n' });
  const before = lab.main();
  // The telemetry cannot be read, and then the traffic cannot be moved back either.
  lab.forge.plant('telemetry', { times: 3 });
  lab.forge.plant('abandon', { times: 3 });
  let result = await lab.drive({ env: { ...ROLL, INFRA_LIMIT: '99' } });
  t.equal('1: the run ends at the rollback, with production split and the migration applied', [result.state, result.reason, lab.records().at(-1).where, production.weight, schemaOf(production)], ['infra', 'forge-unavailable', 'rollback', 10, ['m1']]);
  invariants(t, lab, { inDoubt: true });
  // The next run is not asked for a rollout at all.
  const from = lab.records().length;
  result = await lab.drive({ env: { INFRA_LIMIT: '99' } });
  const back = lab.records().slice(from).find((r) => r.kind === 'rolled-back');
  t.equal('2: it recovers the quick way, and the record says what was taken back out', [back.reason, back.how, back.migrations_down], ['recovered', 'shift', ['m1']]);
  t.check('2: no deployment was made over the candidate', !lab.forge.calls.deploy.some((call) => call.mode === 'rollback' && !call.rollout), JSON.stringify(lab.forge.calls.deploy));
  t.equal('2: then, deploying whole as it was asked to, it lands the change, forward, with its migration', [result.state, lab.forge.state(1), schemaOf(production), production.broken, production.candidate], ['idle', 'merged', ['m1'], '', null]);
  t.check('2: main moved once', lab.main() !== before);
  invariants(t, lab);
});

rolled('T72', 'the quick way back does its work and its answer is lost: it is not asked again blind. The slots are read, they show it was done, and the record says what was taken back out', async (t, lab, production) => {
  lab.pr('feat: a new column, and errors', { ...file('bad'), 'plant/migration-m1': '{"kind": "expand"}\n', 'plant/errors-1': '0.2\n' });
  const before = lab.main();
  lab.forge.plant('abandon', { applied: true });
  const result = await lab.drive({ env: ROLL });
  const back = lastRecord(lab, 'rolled-back');
  t.equal('the verdict stands: rolled back and ejected', [result.state, lab.labels(1), lab.kinds().slice(-2)], ['idle', [LABEL.ejected], ['rolled-back:production', 'ejected:production']]);
  t.equal('the router was asked once', [fired(lab, 'abandon'), lab.forge.calls.rollout.filter((call) => call.op === 'abandon' && !call.failed).length], [1, 1]);
  t.equal('the record says the answer was lost, and what the slots show was taken down', [back.how, back.answer, back.migrations_down], ['shift', 'lost; read from the slots', ['m1']]);
  t.equal('production serves what it served, on the schema it had', [production.answer(), production.candidate, schemaOf(production)], [before, null, []]);
  invariants(t, lab);
});

rolled('T73', 'a change that was set aside does not come back by its label alone: the same head is refused at admission until it changes, or until a person says to roll it out again as it is, and the log says who. Set aside twice, the same commit counts once toward the breaker', async (t, lab, production) => {
  const env = { ...ROLL, BREAKER_THRESHOLD: '1' };
  lab.pr('feat: half as many visitors ask to adopt', { ...file('dull'), 'plant/adoptions-1': '0.05\n' });
  await lab.drive({ env });
  const held = lastRecord(lab, 'ejected');
  t.equal('0: set aside', [[lab.forge.state(1), lab.labels(1)], held.reason], [HELD, 'held']);
  // 1. `queue` goes back on, and nothing else has changed.
  lab.forge.relabel(1);
  let seen = lab.validations().length;
  let visitors = production.samples.length;
  let result = await lab.drive({ env });
  t.equal('1: refused at admission: not staged, no visitor sent to it again', [result.state, lab.validations().length, production.samples.length, [lab.forge.state(1), lab.labels(1)]], ['idle', seen, visitors, HELD]);
  t.equal('1: with a reason of its own that points at the verdict', [lab.kinds().at(-1), lab.records().at(-1).of], ['ejected:held-unchanged', held.seq]);
  t.check('1: and it is told the two ways back', ['Still set aside', 'Push a new commit', `someone other than its author adds \`${LABEL.again}\``, 'the log records who'].every((words) => lab.comments(1).includes(words)), lab.comments(1));
  invariants(t, lab);
  // 2. The label that asks for it, with nobody known to have put it there, is nobody's word.
  lab.forge.prs.get(1).labels.push(LABEL.again);
  lab.forge.relabel(1);
  seen = lab.validations().length;
  result = await lab.drive({ env });
  t.equal('2: refused again', [lab.validations().length, lab.kinds().at(-1)], [seen, 'ejected:held-unchanged']);
  invariants(t, lab);
  // 3. A person puts it there. The head is rolled out again as it is, and the log says who asked.
  lab.forge.labelled(1, LABEL.again, 'a-person');
  lab.forge.relabel(1);
  result = await lab.drive({ env });
  const override = lastRecord(lab, 'override');
  t.equal('3: rolled out again on that word, which is in the log with who gave it and is used up', [lab.validations().length, [override.by, override.of, override.prs[0].number], lab.labels(1)], [seen + 1, ['a-person', held.seq, 1], [LABEL.held]]);
  t.equal('3: and set aside again: the same answer about the same build', lab.kinds().slice(-4), ['override:held', 'intent', 'rolled-back:held', 'ejected:held']);
  t.check('3: set aside twice is one: at a threshold of one, the breaker is untouched', !lab.kinds().includes('breaker-trip'), lab.kinds().join(' '));
  invariants(t, lab);
  // 4. A new head needs nobody's word.
  lab.push('change-1', { 'plant/adoptions-1': null }, 'fix: the adoption form is back where it was');
  lab.forge.pushed(1, { gate: 'success', selftest: 'success' });
  lab.forge.approved(1, 2);
  lab.forge.relabel(1);
  result = await lab.drive({ env });
  t.equal('4: it is rolled out, and lands', [result.state, lab.forge.state(1), lab.labels(1)], ['idle', 'merged', [LABEL.landed]]);
  invariants(t, lab);
});

rolled('T74', 'with a change that carries a migration with no down in the queue, the three things that once halted the lane as roll-forward-only end as what they are: telemetry that cannot be read, a candidate that never took traffic, and a member that moves after promotion', async (t, lab, production) => {
  const env = { ...ROLL, INFRA_LIMIT: '99' };
  const dropping = (n) => lab.pr(`feat: a column dropped (${n})`, { ...file(`drop${n}`), [`plant/migration-c${n}`]: '{"kind": "contract"}\n' });
  // 1. The telemetry cannot be read.
  const first = dropping(1);
  const clean = lab.pr('feat: clean', file('clean'));
  lab.forge.plant('telemetry', { times: 3 });
  let result = await lab.drive({ env });
  t.equal('1: the run ends for the platform, on the clean change\'s rollout; the other was refused before staging', [result.state, result.reason, lab.labels(first), untouched(lab, clean), lab.validations()], ['infra', 'telemetry-unavailable', [LABEL.needsOwner], QUEUED, [String(clean)]]);
  invariants(t, lab);
  // 2. The candidate never takes traffic: there is no marker for it.
  const second = dropping(2);
  production.rig = { marker: 'missing' };
  result = await lab.drive({ env });
  t.equal('2: the run ends for the platform', [result.state, result.reason, lab.labels(second), untouched(lab, clean)], ['infra', 'marker-missing', [LABEL.needsOwner], QUEUED]);
  invariants(t, lab);
  // 3. A member's branch moves after the candidate was promoted and before main moves.
  production.rig = {};
  const third = dropping(3);
  const other = lab.pr('feat: another', file('another'));
  let pushed;
  lab.forge.hooks.onPromote = () => {
    if (pushed) return;
    pushed = lab.push(`change-${clean}`, file('clean-more'));
    lab.forge.pushed(clean);
  };
  result = await lab.drive({ env });
  const back = lastRecord(lab, 'rolled-back');
  t.equal('3: rolled back by a deployment for the member that changed; the other lands', [result.state, back.reason, back.how, lab.labels(third), lab.forge.state(other), [lab.forge.state(clean), lab.labels(clean)]], ['idle', 'member-changed', 'deploy', [LABEL.needsOwner], 'merged', ['open', []]]);
  t.check('none of it halted the lane, and no migration with no down ever reached a slot', !lab.kinds().some((kind) => kind.startsWith('halt')) && lab.ref(REFS.halt) === null && schemaOf(production).length === 0, `${lab.kinds().join(' ')} ${schemaOf(production)}`);
  invariants(t, lab);
});

rolled('T75', 'a candidate this run did not place is in a slot: a rollout is going, so the door stays shut, at any weight, and nothing is placed over it; it opens when that rollout has ended, and what it left is judged as any drift is', async (t, lab, production) => {
  const env = ROLL;   // the default INFRA_LIMIT: T91 is the case that meets it
  lab.pr('feat: one', file('one'));
  const before = lab.main();
  const elsewhere = lab.forge.prs.get(1).head;
  // 1. Somebody else's candidate, taking no traffic yet: what production answers does not show it.
  production.place(elsewhere, 'candidate-elsewhere');
  t.equal('1: production answers as if nothing were there', production.answer(), before);
  let seen = ops(lab).length;
  let result = await lab.drive({ env });
  t.equal('1: the run ends for the platform; nothing was validated, nothing admitted', [result.state, result.reason, lab.validations(), untouched(lab, 1)], ['infra', 'production-busy', [], QUEUED]);
  t.equal('1: and the other rollout was not touched', [ops(lab).slice(seen).filter((op) => op !== 'slots'), production.candidate, production.weight], [[], elsewhere, 0]);
  // 2. The same, with a tenth of the traffic: busy, and not yet a drift.
  production.weight = 10;
  result = await lab.drive({ env });
  t.equal('2: the run ends for the platform again', [result.state, result.reason, lab.validations(), production.candidate, production.weight, lab.ref(REFS.halt)], ['infra', 'production-busy', [], elsewhere, 10, null]);
  // 3. That rollout is abandoned. The door opens, and in the middle of this run's own rollout it is shut to anyone else.
  production.abandon();
  const during = [];
  lab.forge.hooks.onBake = async () => { during.push(await lab.driver({ env }).checkpoint().then(() => 'open', (error) => error.what)); };
  result = await lab.drive({ env });
  lab.forge.hooks.onBake = null;
  t.equal('3: #1 is rolled out and lands', [result.state, lab.forge.state(1)], ['idle', 'merged']);
  t.check('3: at every bake the door would have been shut to anyone else: production is busy', during.length >= 2 && during.every((what) => what === 'production-busy'), during);
  t.equal('3: and afterwards it is open', await lab.driver({ env }).checkpoint().then(() => 'open', (error) => error.what), 'open');
  invariants(t, lab);
  // 4. A rollout nobody in the log knows of is promoted while the queue waits: busy until it ends, and then it is drift.
  lab.pr('feat: two', file('two'));
  const other = lab.forge.prs.get(2).head;
  production.place(other, 'candidate-elsewhere');
  result = await lab.drive({ env });
  t.equal('4: busy', [result.state, result.reason, untouched(lab, 2)], ['infra', 'production-busy', QUEUED]);
  production.promote();
  result = await lab.drive({ env });
  t.equal('4: it ended by being promoted, and production is not what the queue left: halted', [result.state, result.reason, untouched(lab, 2)], ['halted', 'production-drift', QUEUED]);
});

rolled('T90', 'a person\'s word to roll a set-aside head out again is spent when the rollout it bought has an answer, and not before: a run that ends for the platform leaves it standing. The author\'s own label, and a bot\'s, are nobody\'s word', async (t, lab, production) => {
  lab.pr('feat: half as many visitors ask to adopt', { ...file('dull'), 'plant/adoptions-1': '0.05\n' });
  await lab.drive({ env: ROLL });
  const held = lastRecord(lab, 'ejected');
  t.equal('0: set aside', [[lab.forge.state(1), lab.labels(1)], held.reason], [HELD, 'held']);
  // 1. Its author adds the label that asks for it; then something that is not a person does.
  let seen = lab.validations().length;
  for (const who of [lab.forge.prs.get(1).author, 'queue-helper[bot]']) {
    lab.forge.labelled(1, LABEL.again, who);
    lab.forge.relabel(1);
    await lab.drive({ env: ROLL });
    t.equal(`1: ${who} is not a person other than its author: refused, not staged`, [lab.kinds().at(-1), lab.validations().length, lab.kinds().includes('override:held')], ['ejected:held-unchanged', seen, false]);
  }
  // 2. A person does, and who it was cannot be read: that is the platform's, and costs the change nothing.
  lab.forge.labelled(1, LABEL.again, 'a-person');
  lab.forge.relabel(1);
  lab.forge.plant('labelledBy', { times: 9 });
  let result = await lab.drive({ env: ROLL });
  t.equal('2: the run ends for the platform; it is still queued, with the word still on it', [result.state, result.reason, lab.forge.state(1), lab.labels(1).includes('queue'), lab.labels(1).includes(LABEL.again), lab.validations().length], ['infra', 'forge-unavailable', 'open', true, true, seen]);
  lab.forge.infra.length = 0;
  // 3. The rollout that word bought ends with no answer: the provider cannot be read.
  lab.forge.plant('telemetry', { times: 3 });
  result = await lab.drive({ env: ROLL });
  t.equal('3: rolled out on that word, and the run ends for the platform', [result.state, result.reason, lab.kinds().slice(-4)], ['infra', 'telemetry-unavailable', ['override:held', 'intent', 'rolled-back:infra', 'infra']]);
  t.equal('3: it keeps its place', [lab.forge.state(1), lab.labels(1).includes('queue')], ['open', true]);
  invariants(t, lab);
  // 4. The next run. The word has bought no answer yet, so it stands: nobody is asked again, and nothing is refused.
  const from = lab.records().length;
  result = await lab.drive({ env: ROLL });
  t.equal('4: rolled out again on the same word, to an answer: set aside again', [result.state, lab.kinds().slice(from)], ['idle', ['infra-end', 'intent', 'rolled-back:held', 'ejected:held'].filter((kind) => lab.kinds().slice(from).includes(kind))]);
  t.equal('4: not refused for being unchanged, and one word in the log, not two', [lab.kinds().slice(from).includes('ejected:held-unchanged'), lab.kinds().slice(from).includes('ejected:held'), lab.kinds().filter((kind) => kind === 'override:held').length], [false, true, 1]);
  invariants(t, lab);
  // 5. Now it has had its answer, and the word is spent.
  const again = lastRecord(lab, 'ejected');
  lab.forge.relabel(1);
  seen = lab.validations().length;
  await lab.drive({ env: ROLL });
  t.equal('5: `queue` alone is refused, and points at the new verdict', [lab.kinds().at(-1), lab.records().at(-1).of, lab.validations().length], ['ejected:held-unchanged', again.seq, seen]);
  invariants(t, lab);
});

rolled('T91', 'no way round on `production-busy`: a candidate left in a slot halts the lane at the default limit, the halt says what removes it, a clear is refused while it is there and says the same, and those steps as printed get the lane out', async (t, lab, production) => {
  // 1. The candidate is placed and the answer is lost; then it cannot be taken out again, run after run.
  lab.pr('feat: one', file('one'));
  const before = lab.main();
  lab.forge.plant('candidate', { applied: true });
  lab.forge.plant('abandon', { times: 99 });
  let result;
  for (let run = 1; run <= 3; run++) result = await lab.drive({ env: ROLL });
  t.equal('1: three runs end for the platform, and the lane halts at the default limit', [result.state, result.reason, lab.kinds().filter((kind) => kind === 'infra').length], ['halted', 'infra', 3]);
  t.equal('1: the candidate is still in its slot, taking no traffic: production answers as if nothing were there', [typeof production.candidate, production.weight, production.answer()], ['string', 0, before]);
  const placed = production.candidate;
  const halt = lastRecord(lab, 'halt').detail;
  t.check('1: the halt names the candidate and prints the step that removes it, then the clear', [placed.slice(0, 7), 'a clear is refused while one is', `-f mode=sync -f sha=$(git rev-parse origin/${BRANCH})`, '-f action=clear'].every((words) => halt.includes(words)), halt);
  lab.forge.infra.length = 0;
  // 2. A clear on its own, as the halt once said.
  let refused = '';
  await lab.driver({ env: ROLL }).clear('the platform is back', 'owner').catch((error) => { refused = error.message; });
  t.check('2: refused while a candidate is in a slot, naming it and the step that removes it', refused.includes('not cleared') && refused.includes(placed.slice(0, 7)) && refused.includes('mode sync'), refused);
  t.equal('2: and the lane is still halted', lab.ref(REFS.halt) !== null, true);
  // 3. The steps as printed: deploy the lane's head, which replaces what is in both slots; then clear.
  const deployed = await lab.forge.deploy({ sha: before, mode: 'sync', lane: LANE });
  const cleared = await lab.driver({ env: ROLL }).clear('the lane\'s head is deployed; no candidate is left', 'owner');
  t.equal('3: both succeed, and no candidate is left', [deployed.ok, cleared.kind, production.candidate, lab.ref(REFS.halt)], [true, 'clear', null, null]);
  result = await lab.drive({ env: ROLL });
  t.equal('3: the queue runs: #1 is rolled out and lands', [result.state, lab.forge.state(1)], ['idle', 'merged']);
  invariants(t, lab);
  // 4. The same from the other side: a rollout nobody in the log knows of sits in a slot. Three runs find the door shut.
  lab.pr('feat: two', file('two'));
  const elsewhere = lab.forge.prs.get(2).head;
  production.place(elsewhere, 'candidate-elsewhere');
  for (let run = 1; run <= 3; run++) result = await lab.drive({ env: ROLL });
  t.equal('4: halted at the default limit, with the change untouched', [result.state, result.reason, untouched(lab, 2), production.candidate], ['halted', 'infra', QUEUED, elsewhere]);
  t.check('4: and the halt prints the same way out', [elsewhere.slice(0, 7), 'a clear is refused while one is', `-f mode=sync -f sha=$(git rev-parse origin/${BRANCH})`, '-f action=clear'].every((words) => lastRecord(lab, 'halt').detail.includes(words)), lastRecord(lab, 'halt').detail);
  await lab.forge.deploy({ sha: lab.main(), mode: 'sync', lane: LANE });
  await lab.driver({ env: ROLL }).clear('that rollout is ended', 'owner');
  result = await lab.drive({ env: ROLL });
  t.equal('4: out again, by the steps as printed: #2 lands', [result.state, lab.forge.state(2)], ['idle', 'merged']);
  invariants(t, lab);
});

rolled('T92', 'a change that is set aside is told what will let it in again, and each thing it is told works. `queue` alone does not; nor does the same commit in another pull request; nor a run that was not asked for a rollout', async (t, lab, production) => {
  lab.pr('feat: half as many visitors ask to adopt', { ...file('dull'), 'plant/adoptions-1': '0.05\n' });
  await lab.drive({ env: ROLL });
  const held = lastRecord(lab, 'ejected');
  t.equal('0: set aside', [[lab.forge.state(1), lab.labels(1)], held.reason], [HELD, 'held']);
  const told = lab.comments(1);
  t.check('0: it is told that `queue` alone will not do, and the two things that will', ['Adding `queue` again on its own is refused', 'Push a new commit', `someone other than its author adds \`${LABEL.again}\``].every((words) => told.includes(words)) && !told.includes('Add `queue` again and it is rolled out again'), told);
  // 1. `queue` alone: refused, as it was told.
  lab.forge.relabel(1);
  let seen = lab.validations().length;
  await lab.drive({ env: ROLL });
  t.equal('1: refused, not staged', [lab.kinds().at(-1), lab.validations().length], ['ejected:held-unchanged', seen]);
  // 2. The same commit, in a new pull request: the verdict was about the commit.
  lab.forge.prs.get(1).closed = true;
  const second = ++lab.numbers;
  lab.author(['push', '-q', 'origin', `${held.prs[0].head}:refs/heads/again`]);
  lab.forge.open({ number: second, title: 'feat: the same commit again', ref: 'again' });
  t.equal('2: another pull request, the same commit', [lab.forge.prs.get(second).head, second !== 1], [held.prs[0].head, true]);
  await lab.drive({ env: ROLL });
  t.equal('2: refused under the verdict on that commit, not staged', [lab.kinds().at(-1), lab.records().at(-1).of, lab.validations().length, lab.labels(second)], ['ejected:held-unchanged', held.seq, seen, [LABEL.held]]);
  // 3. A run that was not asked for a rollout does not land it whole.
  lab.forge.relabel(second);
  await lab.drive();
  t.equal('3: refused there too: nothing staged, nothing deployed, not merged', [lab.kinds().at(-1), lab.validations().length, lab.deploys().filter((deploy) => deploy.startsWith('group')), lab.forge.state(second)], ['ejected:held-unchanged', seen, [], 'open']);
  // 4. The first thing it was told: someone other than its author adds the label, beside `queue`.
  lab.forge.labelled(second, LABEL.again, 'a-person');
  lab.forge.relabel(second);
  await lab.drive({ env: ROLL });
  t.equal('4: rolled out again as it is, on that word (and set aside again: it is the same build)', [lab.validations().length, lab.kinds().slice(-4)], [seen + 1, ['override:held', 'intent', 'rolled-back:held', 'ejected:held']]);
  // 5. The second thing it was told: a new commit.
  //    (The commit is rewritten, not added to, so that the one that was set aside is in no branch that lands.)
  lab.amend('again', { 'plant/adoptions-1': null });
  lab.forge.pushed(second, { gate: 'success', selftest: 'success' });
  lab.forge.approved(second, 2);
  lab.forge.relabel(second);
  const result = await lab.drive({ env: ROLL });
  t.equal('5: rolled out with nobody\'s word, and it lands; the commit that was set aside never did', [result.state, lab.forge.state(second), lab.forge.state(1), lab.kinds().filter((kind) => kind === 'override:held').length], ['idle', 'merged', 'closed', 1]);
  invariants(t, lab);
});

rolled('T93', 'recovery puts back only what its own group left: a candidate in the slot that is not the unfinished group\'s is somebody else\'s rollout. It is left where it is, nothing is recorded as rolled back, and the door answers that production is busy', async (t, lab, production) => {
  const env = { ...ROLL, INFRA_LIMIT: '99' };
  lab.pr('feat: one', file('one'));
  lab.pr('feat: two', file('two'), { labels: [] });
  const before = lab.main();
  // A run dies in the middle of #1's rollout: no answer, and the traffic could not be moved back.
  lab.forge.plant('telemetry', { times: 3 });
  lab.forge.plant('abandon', { times: 3 });
  let result = await lab.drive({ env });
  t.equal('0: production is in doubt, with an intent that stands', [result.state, lab.records().at(-1).where, unsettled(lab.records())?.kind], ['infra', 'rollback', 'intent']);
  // Before the next run, that candidate is gone and another build is in the slot, with a tenth of the traffic.
  const elsewhere = lab.forge.prs.get(2).head;
  production.abandon();
  production.place(elsewhere, 'candidate-elsewhere');
  production.weight = 10;
  const from = lab.records().length;
  const asked = ops(lab).length;
  result = await lab.drive({ env });
  t.equal('1: the other rollout is not touched', [production.candidate, production.weight, opsSince(lab, asked).filter((op) => ['abandon', 'weight', 'promote', 'candidate'].includes(op))], [elsewhere, 10, []]);
  t.equal('1: nothing is recorded as this group\'s rollback, and the intent still stands', [lab.kinds().slice(from).filter((kind) => kind.startsWith('rolled-back')), unsettled(lab.records())?.kind], [[], 'intent']);
  t.equal('1: the run ends because production is busy, and nothing was deployed over it', [result.state, result.reason, lab.deploys().filter((deploy) => deploy.startsWith('rollback'))], ['infra', 'production-busy', []]);
  t.equal('1: #1 is where it was', untouched(lab, 1), QUEUED);
  // That rollout ends. Now the unfinished group is recovered, and the queue goes on.
  production.abandon();
  result = await lab.drive({ env });
  t.equal('2: recovered, and #1 is rolled out and lands', [result.state, lab.kinds().slice(from).filter((kind) => kind.startsWith('rolled-back')), lab.forge.state(1), production.answer() === lab.main(), lab.main() !== before], ['idle', ['rolled-back:recovered'], 'merged', true, true]);
  invariants(t, lab);
});

test('T94', 'the breaker counts a verdict each time one is given, in every lane and whatever the run asked for: one head that fails staging, is labelled again as it was and fails again is two', async (t, lab) => {
  const env = { BREAKER_THRESHOLD: '1' };
  lab.pr('feat: always broken', { ...file('broken'), 'fault.json': '{"fault": "js-error"}\n' });
  await lab.drive({ env });
  t.equal('1: ejected on a failed gate; one verdict is not above a threshold of one', [lab.labels(1), lab.kinds().filter((kind) => kind === 'ejected:failed').length, lab.kinds().includes('breaker-trip')], [[LABEL.ejected], 1, false]);
  lab.forge.relabel(1);
  await lab.drive({ env });
  t.equal('2: the same head, ejected again', [lab.labels(1), lab.kinds().filter((kind) => kind === 'ejected:failed').length], [[LABEL.ejected], 2]);
  lab.pr('feat: clean', file('clean'));
  const result = await lab.drive({ env });
  const trip = lastRecord(lab, 'breaker-trip');
  t.equal('3: two verdicts are two: the breaker trips, with the count in the log', [result.state, trip?.count, trip?.threshold, lab.forge.state(2)], ['idle', 2, 1, 'merged']);
  invariants(t, lab);
});

rolled('T95', 'a run told to stop while staging is running places nothing: the candidate is not put in a slot and its migration is not applied, only to be taken out again', async (t, lab, production) => {
  lab.pr('feat: a new column', { ...file('good'), 'plant/migration-m1': '{"kind": "expand"}\n' });
  const driver = lab.driver({ env: ROLL });
  lab.forge.hooks.onValidate = () => { lab.forge.hooks.onValidate = null; driver.cancel('SIGTERM'); };
  const result = await driver.run();
  t.equal('the run ends, told to stop', [result.state, result.reason], ['infra', 'run-cancelled']);
  t.equal('nothing was placed, no migration was applied, and no visitor was sent anywhere', [ops(lab), schemaOf(production), production.candidate, production.samples.filter((sample) => sample.slot === 'candidate').length], [[], [], null, 0]);
  t.check('no intent was written: production was never in doubt', !lab.kinds().includes('intent'), lab.kinds().join(' '));
  t.equal('the change keeps its place', untouched(lab, 1), QUEUED);
  invariants(t, lab);
  const again = await lab.drive({ env: ROLL });
  t.equal('and the next run rolls it out', [again.state, lab.forge.state(1), schemaOf(production)], ['idle', 'merged', ['m1']]);
});

rolled('T96', 'settings that could not be carried out are refused before anything is placed; and a reset, refused while production\'s schema holds a migration with no down that the branch it follows does not carry, goes through once that branch carries it', async (t, lab, production) => {
  // 1. A step that is longer than the whole rollout may take, and a warm-up that leaves the first step nothing to judge.
  lab.pr('feat: one', file('one'));
  for (const [bad, words] of [[{ ROLLOUT_STEPS: '10:200', ROLLOUT_MAX_MINUTES: '120' }, 'ROLLOUT_MAX_MINUTES'], [{ ROLLOUT_STEPS: '10:5,50:10', ROLLOUT_WARMUP_MINUTES: '5' }, 'ROLLOUT_WARMUP_MINUTES']]) {
    let refused = '';
    try { await lab.drive({ env: { ...ROLL, ...bad } }); } catch (error) { refused = error.message; }
    t.check(`1: ${Object.keys(bad).join(' with ')} is refused, by name`, refused.includes(words), refused || 'not refused');
    t.equal('1: before anything was validated or placed', [lab.validations(), ops(lab), untouched(lab, 1)], [[], [], QUEUED]);
  }
  // 2. A setting given as an empty string is not given: the default, as for the others.
  const result = await lab.drive({ env: { ...ROLL, ROLLOUT_FAIL_Z: '', ROLLOUT_MARGIN_Z: '', ROLLOUT_BUSINESS_Z: '', ROLLOUT_STEPS: '' } });
  t.equal('2: rolled out with the defaults, and it lands', [result.state, lab.forge.state(1), lab.forge.calls.rollout.filter((call) => call.op === 'weight').map((call) => call.to)], ['idle', 'merged', [10, 50]]);
  invariants(t, lab);
  // 3. A migration with no down is landed by hand, as the queue asks, and deployed. The lane cannot be reset
  //    to a branch that does not carry it, and can once it does.
  const SOURCE = laneNamed(LANE.resetsTo);
  const fixed = lab.outside({ ...file('dropped'), 'plant/migration-m9': '{"kind": "contract"}\n' }, 'feat: the old column dropped, landed by hand', { lane: LANE });
  await lab.forge.deploy({ sha: fixed, mode: 'sync', lane: LANE });
  await lab.driver({ env: ROLL }).clear('landed by hand and deployed', 'owner');
  t.equal('3: production serves it, on a schema with the migration', [production.answer(), schemaOf(production)], [fixed, ['m9']]);
  let refused = '';
  await lab.driver({ env: ROLL }).reset('start over', 'owner').catch((error) => { refused = error.message; });
  t.check('3: a reset is refused, and says what would let it through', refused.includes('not reset') && refused.includes('m9') && refused.includes(`until \`${SOURCE.branch}\` carries it`), refused);
  lab.outside({ 'plant/migration-m9': '{"kind": "contract"}\n' }, 'feat: the same migration, where the lane follows', { lane: SOURCE });
  lab.forge.productions[SOURCE.name].serving = lab.ref(SOURCE.refs.branch);
  lab.otherRefs = lab.snapshot(OTHER);   // the branch the lane follows was moved by this case, on purpose
  const record = await lab.driver({ env: ROLL }).reset('the branch it follows carries the migration now', 'owner');
  t.equal('3: and goes through once it does; the schema keeps the migration', [record.kind, schemaOf(production), production.broken], ['reset', ['m9'], '']);
  invariants(t, lab);
});

rolled('T97', 'two ways a run ends that are not the rollout\'s own, and where each leaves the traffic. The git remote cannot be reached when a rollout has to go back: nothing can be recorded, and the traffic goes back all the same. A halt for an evidence streak comes before anything is placed', async (t, lab, production) => {
  lab.dates = { QUEUE_NETWORK_PAUSE_MS: '1' };
  lab.pr('feat: a new column, and errors', { ...file('bad'), 'plant/migration-m1': '{"kind": "expand"}\n', 'plant/errors-1': '0.2\n' });
  const before = lab.main();
  const url = lab.sh(lab.driverDir, ['remote', 'get-url', 'origin']);
  // 1. During the first bake the remote goes away. The candidate then fails on its error rate, and the way
  //    back starts by reading the remote. Nothing listens on port 1: the real git is refused a connection.
  lab.forge.hooks.onBake = () => { lab.forge.hooks.onBake = null; lab.sh(lab.driverDir, ['remote', 'set-url', 'origin', 'http://127.0.0.1:1/o/r.git']); };
  let died = '';
  let result = await lab.drive({ env: ROLL }).catch((error) => { died = error.message.split('\n')[0]; return { state: 'dead' }; });
  lab.sh(lab.driverDir, ['remote', 'set-url', 'origin', url]);
  t.equal('1: the driver did not die: the run ends for the platform', [died, result.state, result.reason], ['', 'infra', 'remote-unreachable']);
  t.equal('1: the traffic is back on the build that was there, alone, and the candidate\'s migration is out', [production.answer(), production.candidate, production.weight, schemaOf(production)], [before, null, 0, []]);
  t.check('1: nothing could be written: the intent stands, and nothing says the change failed', lab.kinds().at(-1) === 'intent' && unsettled(lab.records())?.kind === 'intent' && same(untouched(lab, 1), QUEUED), `${lab.kinds().join(' ')} ${JSON.stringify(untouched(lab, 1))}`);
  t.equal('1: main and the tag are where they were', [lab.main(), lab.tag()], [before, before]);
  // 2. The remote is back. Recovery writes down what it finds, and the change is rolled out again to its verdict.
  const from = lab.records().length;
  result = await lab.drive({ env: ROLL });
  t.equal('2: recovered; then rolled out again and ejected on its error rate', [result.state, lab.kinds().slice(from).filter((kind) => kind.startsWith('rolled-back') || kind.startsWith('ejected')), lab.labels(1)], ['idle', ['rolled-back:recovered', 'rolled-back:production', 'ejected:production'], [LABEL.ejected]]);
  invariants(t, lab);
  // 3. Every run with a change on it loses its runner, and the base alone gets through: after the streak of
  //    ejections on evidence the queue halts. All of that is staging: no candidate was ever placed.
  for (const n of [2, 3, 4]) lab.pr(`feat: clean ${n}`, file(`c${n}`));
  lab.forge.plant('validate', { what: 'runner-lost', when: (forge, about) => !about.control });
  const asked = ops(lab).length;
  result = await lab.drive({ env: ROLL });
  t.equal('3: halted for the streak, with nothing placed and the traffic where it was', [result.state, result.reason, opsSince(lab, asked), production.candidate, production.weight, production.answer()], ['halted', 'evidence-streak', [], null, 0, before]);
  invariants(t, lab, { halted: 'evidence-streak' });
});

// A git remote that answers, and not in words git's own list of "could not be reached" has: a server of its
// own, in a process of its own (the driver's git calls block this one), on 127.0.0.1 and a port the system picks.
//   429     every request is answered HTTP 429
//   hangup  every request is heard and the connection closed without a word ("Empty reply from server")
const answering = (how) => new Promise((resolve, reject) => {
  const script = how === '429'
    ? 'const server = require("node:http").createServer((request, response) => { response.statusCode = 429; response.end("slow down\\n"); });'
    : 'const server = require("node:net").createServer((socket) => socket.on("data", () => socket.end()));';
  const child = spawn(process.execPath, ['-e', `${script} server.listen(0, "127.0.0.1", () => console.log(server.address().port));`], { stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  child.on('error', reject);
  child.stdout.on('data', (chunk) => { out += chunk; if (out.includes('\n')) resolve({ url: `http://127.0.0.1:${out.trim()}/o/r.git`, stop: () => child.kill() }); });
});
const originOf = (lab) => lab.sh(lab.driverDir, ['remote', 'get-url', 'origin']);
const pointAt = (lab, url) => lab.sh(lab.driverDir, ['remote', 'set-url', 'origin', url]);
const BAD = { 'plant/migration-m1': '{"kind": "expand"}\n', 'plant/errors-1': '0.2\n' };

rolled('T98', 'the git remote answers, in words git has no list for (HTTP 429; a connection closed without a word), while a rollout has to go back: that is the platform\'s, like any failure to read the remote. The driver does not die, and the traffic is not left split', async (t, lab, production) => {
  const url = originOf(lab);
  let number = 0;
  for (const how of ['429', 'hangup']) {
    number += 1;
    lab.pr(`feat: a new column, and errors (${how})`, { ...file(`bad-${how}`), ...BAD });
    const before = lab.main();
    const remote = await answering(how);
    lab.forge.hooks.onBake = () => { lab.forge.hooks.onBake = null; pointAt(lab, remote.url); };
    let died = '';
    let result = await lab.drive({ env: ROLL }).catch((error) => { died = error.message.split('\n').slice(0, 3).join(' | '); return { state: 'dead' }; });
    pointAt(lab, url);
    remote.stop();
    t.equal(`${how}: the driver did not die: the run ends for the platform`, [died, result.state, result.reason], ['', 'infra', 'remote-unreachable']);
    t.equal(`${how}: the traffic is back on the build that was there, alone, and the candidate's migration is out`, [production.answer(), production.candidate, production.weight, schemaOf(production)], [before, null, 0, []]);
    t.check(`${how}: nothing could be written: the intent stands, and nothing says the change failed`, lab.kinds().at(-1) === 'intent' && unsettled(lab.records())?.kind === 'intent' && same(untouched(lab, number), QUEUED), `${lab.kinds().slice(-3).join(' ')} ${JSON.stringify(untouched(lab, number))}`);
    const from = lab.records().length;
    result = await lab.drive({ env: ROLL });
    t.equal(`${how}: the remote is back: recovered, then rolled out again and ejected on its error rate`, [result.state, lab.kinds().slice(from).filter((kind) => kind.startsWith('rolled-back') || kind.startsWith('ejected')), lab.labels(number)], ['idle', ['rolled-back:recovered', 'rolled-back:production', 'ejected:production'], [LABEL.ejected]]);
    invariants(t, lab);
  }
});

rolled('T99', 'whatever goes wrong on the way back that is not the platform\'s failure (an answer about the slots with no word of the schema; something thrown that nobody foresaw) does not end the driver with a candidate keeping its traffic: the traffic is moved back, or the run ends recorded with production in doubt', async (t, lab, production) => {
  const env = { ...ROLL, INFRA_LIMIT: '9' };
  // 1. The slots are answered with no `schema` field at all.
  lab.pr('feat: a new column, and errors', { ...file('bad'), ...BAD });
  const before = lab.main();
  // (From the first bake on: the build is placed first, by a stand-in that reads its own schema to do it.)
  lab.forge.hooks.onBake = () => { lab.forge.hooks.onBake = null; production.rig = { noSchema: true }; };
  let died = '';
  let result = await lab.drive({ env }).catch((error) => { died = error.message.split('\n')[0]; return { state: 'dead' }; });
  t.equal('1: the driver did not die; the verdict stands and the traffic is back', [died, result.state, lab.kinds().slice(-2), production.answer(), production.candidate, production.weight], ['', 'idle', ['rolled-back:production', 'ejected:production'], before, null, 0]);
  production.rig = {};
  invariants(t, lab);
  // 2. The provider cannot be read, so the group's rollout ends with no answer and production is to go back.
  //    Asking for the slots then throws something that is nobody's platform error, once, as the way back begins.
  lab.pr('feat: more errors', { ...file('bad2'), 'plant/errors-2': '0.2\n' });
  lab.forge.plant('telemetry', { times: 3 });
  const real = lab.forge.slots.bind(lab.forge);
  let armed = false;
  lab.forge.slots = async (...args) => { if (armed) { armed = false; throw new TypeError('planted: not a platform error'); } return real(...args); };
  lab.forge.hooks.onBake = () => { lab.forge.hooks.onBake = null; armed = true; };
  died = '';
  result = await lab.drive({ env }).catch((error) => { died = error.message.split('\n')[0]; return { state: 'dead' }; });
  t.equal('2: the driver did not die: the run ends recorded, at the rollback', [died, result.state, lab.records().at(-1).kind, lab.records().at(-1).where], ['', 'infra', 'infra', 'rollback']);
  t.check('2: and the record says production is in doubt', /in doubt/.test(lab.records().at(-1).detail) && unsettled(lab.records())?.kind === 'intent', lab.records().at(-1).detail);
  t.equal('2: nobody was blamed for it', untouched(lab, 2), QUEUED);
  invariants(t, lab, { inDoubt: true });
  const from = lab.records().length;
  result = await lab.drive({ env });
  t.equal('2: the next run puts production back, and the change gets its verdict', [result.state, lab.kinds().slice(from).filter((kind) => kind.startsWith('rolled-back') || kind.startsWith('ejected')), production.answer()], ['idle', ['rolled-back:recovered', 'rolled-back:production', 'ejected:production'], before]);
  invariants(t, lab);
});

rolled('T100', 'the traffic is moved back before the remote is asked anything: with a remote that refuses every connection, and the waits between tries as long as they are, the candidate has no traffic by the first time the way back reads the remote', async (t, lab, production) => {
  lab.pr('feat: a new column, and errors', { ...file('bad'), ...BAD });
  const before = lab.main();
  const url = originOf(lab);
  const driver = lab.driver({ env: ROLL });
  // What production held each time the driver read the remote, from the moment the remote went away.
  let away = false;
  const asked = [];
  const sync = driver.git.sync.bind(driver.git);
  driver.git.sync = () => { if (away) asked.push([production.candidate, production.weight, schemaOf(production)]); return sync(); };
  // Nothing listens on port 1. No pause is set: the tries are five, ten and fifteen seconds apart, as in a real run.
  lab.forge.hooks.onBake = () => { lab.forge.hooks.onBake = null; away = true; pointAt(lab, 'http://127.0.0.1:1/o/r.git'); };
  let died = '';
  const result = await driver.run().catch((error) => { died = error.message.split('\n')[0]; return { state: 'dead' }; });
  pointAt(lab, url);
  t.equal('the run ends for the platform', [died, result.state, result.reason], ['', 'infra', 'remote-unreachable']);
  t.check('the way back did read the remote', asked.length >= 1, `${asked.length} reads`);
  t.equal('and the first time it did, the traffic was already back: no candidate, no weight, its migration out', asked[0], [null, 0, []]);
  t.equal('production serves the build that was there', production.answer(), before);
});

rolled('T101', 'a step is judged on telemetry that is new since the last look. A provider that goes on giving its last answer has said nothing about the step, and the step is not passed on the counts of the one before it', async (t, lab, production) => {
  lab.pr('feat: fine with a tenth of the traffic', file('late'));
  const before = lab.main();
  // The provider answers once and then repeats itself. From the second step the candidate answers half its visits with an error.
  production.rig = { frozen: true };
  let bakes = 0;
  lab.forge.hooks.onBake = () => { bakes += 1; if (bakes === 1) production.rig = { frozen: true, errors: { candidate: 0.5 } }; };
  let result = await lab.drive({ env: ROLL });
  lab.forge.hooks.onBake = null;
  t.equal('1: not promoted: the run ends with no answer, and the change keeps its place', [result.state, result.reason, lab.main(), untouched(lab, 1)], ['infra', 'telemetry-inconclusive', before, QUEUED]);
  const steps = lastRecord(lab, 'rolled-back')?.rollout?.steps || [];
  t.equal('1: the first step passed on what it saw; the second saw nothing new, three looks running', steps.map((step) => [step.weight, step.verdict, step.reason]), [[10, 'pass', 'not-worse'], [50, 'unknown', 'no-new-data'], [50, 'unknown', 'no-new-data'], [50, 'unknown', 'no-new-data']]);
  t.equal('1: traffic is back', [production.answer(), production.candidate, production.weight], [before, null, 0]);
  invariants(t, lab);
  // 2. The provider says something new again, and the change gets the verdict it had coming.
  production.rig = { errors: { candidate: 0.5 } };
  result = await lab.drive({ env: ROLL });
  t.equal('2: ejected on its error rate', [result.state, lab.kinds().slice(-2), lab.labels(1)], ['idle', ['rolled-back:production', 'ejected:production'], [LABEL.ejected]]);
  invariants(t, lab);
});

rolled('T102', 'a run that was not asked for a rollout deploys whole and goes back whole, as it always did, whatever migrations the group carries: production that cannot be read after the deploy, and a member that moves while it is deployed, end as they do without a rollout, and nothing halts as roll-forward-only', async (t, lab, production) => {
  const env = { INFRA_LIMIT: '9' };
  const dropping = (n) => ({ ...file(`drop${n}`), [`plant/migration-c${n}`]: '{"kind": "contract"}\n' });
  // 1. Production cannot be read once the group is on it.
  lab.pr('feat: a column dropped', dropping(1));
  const before = lab.main();
  lab.forge.plant('productionServing', { when: (forge) => forge.lastDeploy?.mode === 'group' });
  let result = await lab.drive({ env });
  t.equal('1: the run ends for the platform, as without a rollout', [result.state, result.reason, lab.records().at(-1).where], ['infra', 'observation-unavailable', 'production']);
  t.equal('1: production put back by a deployment and read back; nothing halted', [lab.main(), lab.tag(), production.serving, lab.deploys(), lab.ref(REFS.halt)], [before, before, before, ['group:ok', 'rollback:ok'], null]);
  t.equal('1: the log', lab.kinds().slice(-3), ['intent', 'rolled-back:infra', 'infra']);
  t.equal('1: #1 is where it was', untouched(lab, 1), QUEUED);
  lab.forge.infra = [];
  // 2. A member's branch moves while the group is deployed. The clean change behind it lands.
  lab.pr('feat: clean', file('clean'));
  let pushed;
  lab.forge.hooks.onDeploy = ({ mode }) => {
    if (mode !== 'group' || pushed) return;
    pushed = lab.push('change-1', file('drop1-more'));
    lab.forge.pushed(1);
  };
  const from = lab.records().length;
  result = await lab.drive({ env });
  lab.forge.hooks.onDeploy = null;
  t.equal('2: rolled back for the member that changed, and the other lands; nothing halted', [result.state, lab.kinds().slice(from).filter((kind) => !kind.startsWith('infra')), lab.forge.state(2), [lab.forge.state(1), lab.labels(1)], lab.ref(REFS.halt)], ['idle', ['intent', 'ejected:head-moved', 'rolled-back:member-changed', 'intent', 'landed'], 'merged', ['open', []], null]);
  t.check('2: no halt was ever written', !lab.kinds().some((kind) => kind.startsWith('halt')), lab.kinds().join(' '));
});

rolled('T103', 'verification was sent, and the provider counts none of it apart: the label was lost on the way, so the probes are among the visitors or nowhere, and the rates are not to be believed. That is unknown, and the platform\'s: the change is not set aside, and the breaker has nothing to count', async (t, lab, production) => {
  const env = { ...ROLL, BREAKER_THRESHOLD: '1' };
  production.rig = { dropLabel: true, probes: 400 };
  lab.pr('feat: clean', file('clean'));
  lab.pr('feat: clean too', file('clean2'));
  const before = lab.main();
  let result = await lab.drive({ env: { ...env, GROUP_MAX: '1' } });
  t.equal('1: the run ends with no answer; nothing is promoted', [result.state, result.reason, lab.main()], ['infra', 'telemetry-inconclusive', before]);
  t.equal('1: nobody is set aside, nobody is ejected, and both keep their places', [untouched(lab, 1), untouched(lab, 2), lab.kinds().filter((kind) => kind.startsWith('ejected') || kind.startsWith('breaker'))], [QUEUED, QUEUED, []]);
  const seen = lastRecord(lab, 'rolled-back').rollout.steps[0];
  t.equal('1: the answer says why: probes were sent, none is counted apart, and the visits are too many by exactly the probes', [seen.verdict, seen.reason, seen.candidate.visits, seen.candidate.synthetic_visits], ['unknown', 'probes-uncounted', 900 + 400, 0]);
  t.equal('1: traffic is back', [production.answer(), production.candidate, production.weight], [before, null, 0]);
  invariants(t, lab);
  // 2. The label arrives again. The same two changes, as they were, land.
  production.rig = { probes: 400 };
  result = await lab.drive({ env });
  t.equal('2: both land', [result.state, lab.forge.state(1), lab.forge.state(2)], ['idle', 'merged', 'merged']);
  invariants(t, lab);
});

rolled('T104', 'the door asks production\'s slots itself. A forge that lists production runs and nothing else still meets a shut door when a candidate sits in a slot, in a run that rolls out and in one that does not', async (t, lab, production) => {
  lab.pr('feat: one', file('one'));
  const before = lab.main();
  const elsewhere = lab.forge.prs.get(1).head;
  // The forge answers the base's question and no more: which production runs are queued or going. None is.
  lab.forge.productionBusy = async () => [];
  production.place(elsewhere, 'candidate-elsewhere');
  let result = await lab.drive({ env: ROLL });
  t.equal('1: asked for a rollout: the run ends because production is busy, and nothing is placed over the candidate', [result.state, result.reason, lab.validations(), production.candidate, production.weight], ['infra', 'production-busy', [], elsewhere, 0]);
  result = await lab.drive();
  t.equal('2: not asked for one: the same door, and nothing is deployed over it', [result.state, result.reason, lab.validations(), lab.deploys(), production.candidate], ['infra', 'production-busy', [], [], elsewhere]);
  t.equal('2: #1 is where it was', [untouched(lab, 1), lab.main()], [QUEUED, before]);
  production.abandon();
  result = await lab.drive({ env: ROLL });
  t.equal('3: that rollout over, the queue goes on', [result.state, lab.forge.state(1)], ['idle', 'merged']);
  invariants(t, lab);
});

rolled('T105', 'a person\'s word is for one stay in the queue. Whichever way the change leaves it (its label taken off while staging runs; a check gone red), `queue` alone on the same commit afterwards is refused as before', async (t, lab, production) => {
  lab.pr('feat: half as many visitors ask to adopt', { ...file('dull'), 'plant/adoptions-1': '0.05\n' });
  await lab.drive({ env: ROLL });
  const held = lastRecord(lab, 'ejected');
  t.equal('0: set aside', [[lab.forge.state(1), lab.labels(1)], held.reason], [HELD, 'held']);
  // 1. A person gives the word. While staging runs, `queue` is taken off again.
  lab.forge.labelled(1, LABEL.again, 'a-person');
  lab.forge.relabel(1);
  lab.forge.hooks.onValidate = async () => { lab.forge.hooks.onValidate = null; await lab.forge.label(1, { remove: [LABEL.queue] }); };
  let from = lab.records().length;
  await lab.drive({ env: ROLL });
  t.equal('1: the word was taken, and the change left before any rollout', [lab.kinds().slice(from).filter((kind) => kind.startsWith('override') || kind.startsWith('ejected') || kind === 'intent')], [['override:held', 'ejected:label-removed']]);
  lab.forge.relabel(1);
  let seen = lab.validations().length;
  await lab.drive({ env: ROLL });
  t.equal('1: `queue` alone, later: refused as before, not staged', [lab.kinds().at(-1), lab.records().at(-1).of, lab.validations().length], ['ejected:held-unchanged', held.seq, seen]);
  invariants(t, lab);
  // 2. The word again; this time a check is red when its turn comes, and it is ejected for that.
  lab.forge.labelled(1, LABEL.again, 'a-person');
  lab.forge.relabel(1, { gate: 'failure', selftest: 'success' });
  await lab.drive({ env: ROLL });
  t.equal('2: out for its check, and the word does not stay behind on it', [lab.kinds().at(-1), lab.labels(1).includes(LABEL.again)], ['ejected:checks', false]);
  lab.forge.relabel(1);
  seen = lab.validations().length;
  await lab.drive({ env: ROLL });
  t.equal('2: `queue` alone, with its checks green again: refused as before, not staged', [lab.kinds().at(-1), lab.validations().length], ['ejected:held-unchanged', seen]);
  // No invariants here: ejected for its check while it carried `queue:held`, it now carries two outcome labels.
  // That is a defect that stands (docs/rollout-model.md, section 8), and not this case's to hide.
});

rolled('T106', 'the traffic is said to be back only when the router\'s answer and production say so. With the remote out of reach and a way back that did not verify, the run says production is in doubt, and the next run puts it back', async (t, lab, production) => {
  lab.dates = { QUEUE_NETWORK_PAUSE_MS: '1' };
  lab.pr('feat: a new column, and errors', { ...file('bad'), ...BAD });
  const before = lab.main();
  const url = originOf(lab);
  // The router carries the abandon out and reports that what the stable slot serves is not what it should be.
  lab.forge.failRollback = true;
  lab.forge.hooks.onBake = () => { lab.forge.hooks.onBake = null; pointAt(lab, 'http://127.0.0.1:1/o/r.git'); };
  let died = '';
  let result = await lab.drive({ env: ROLL }).catch((error) => { died = error.message.split('\n')[0]; return { state: 'dead' }; });
  pointAt(lab, url);
  lab.forge.failRollback = false;
  t.equal('1: the run ends for the platform; production is not on the build that was there', [died, result.state, result.reason, production.answer() === before], ['', 'infra', 'remote-unreachable', false]);
  const said = lab.lines.filter((line) => /the git remote cannot be re/.test(line)).join(' | ');
  t.check('1: it does not say the traffic is back', !/the traffic is back/.test(said), said);
  t.check('1: it says the way back did not verify, and that production is in doubt', /did not verify|not verified/.test(said) && /in doubt/i.test(said), said);
  const from = lab.records().length;
  result = await lab.drive({ env: ROLL });
  t.equal('2: the next run puts production back, and the change gets its verdict', [result.state, lab.kinds().slice(from).filter((kind) => kind.startsWith('rolled-back') || kind.startsWith('ejected')), production.answer()], ['idle', ['rolled-back:recovered', 'rolled-back:production', 'ejected:production'], before]);
  invariants(t, lab);
});

// ---------------------------------------------------------------------------------------------

// One case runs in this process. Several run as child processes, a few at a time, because
// every case is hundreds of short git commands and the cases share nothing.
// The platform cases (T36 on) run twice in the main lane, once each way in to the estate: the stand-in as the
// driver's forge, and the real adapter over a stand-in for GitHub. T50 compares the two itself. QUEUE_ADAPTER
// picks one way for every case that is run.
const twice = (id) => LANE.name === 'main' && !process.env.QUEUE_ADAPTER && Number(id.slice(1)) >= 36 && !['T50', 'T51'].includes(id);
const wanted = cases.filter(({ id }) => !only.length || only.includes(id)).flatMap((each) => (twice(each.id) ? [{ ...each, adapter: 'fake' }, { ...each, adapter: 'github' }] : [{ ...each, adapter: ADAPTER }]));
const unknown = only.filter((id) => !cases.some((c) => c.id === id));
if (unknown.length) { console.error(`no such case: ${unknown.join(', ')}`); process.exit(2); }
let bad = 0;
if (wanted.length === 1 && wanted[0].adapter === ADAPTER) {
  const [{ id, title, run }] = wanted;
  const t = new Checks();
  try { await run(t, await Lab.make(WORK, id, { fault: FAULT })); } catch (error) { t.failures.push(`threw: ${error.stack || error.message}`); }
  const way = ADAPTER === 'github' ? ' [the real adapter]' : '';
  if (t.failures.length) { bad++; console.log(`FAIL ${id}${way} ${title}`); for (const failure of t.failures) console.log(`       ${failure}`); }
  else console.log(`ok   ${id}${way} ${title} (${t.count} checks)`);
  if (process.env.QUEUE_TEST_CHILD) process.exit(bad ? 1 : 0);
} else {
  const jobs = Math.max(1, Number(process.env.JOBS) || Math.min(4, Math.floor(os.availableParallelism() / 2)));
  const results = new Map();
  let next = 0;
  const worker = async () => {
    while (next < wanted.length) {
      const { id, adapter } = wanted[next++];
      results.set(`${id} ${adapter}`, await new Promise((resolve) => {
        const child = spawn(process.execPath, [fileURLToPath(import.meta.url), id], { env: { ...process.env, WORK: adapter === 'fake' ? WORK : `${WORK}/${adapter}`, QUEUE_ADAPTER: adapter, QUEUE_TEST_CHILD: '1' } });
        let out = '';
        child.stdout.on('data', (chunk) => { out += chunk; });
        child.stderr.on('data', (chunk) => { out += chunk; });
        child.on('close', (status) => resolve({ status, out: out.trim() }));
      }));
    }
  };
  await Promise.all(Array.from({ length: jobs }, worker));
  for (const { id, title, adapter } of wanted) {
    const result = results.get(`${id} ${adapter}`);
    if (result.status !== 0) bad++;
    console.log(result.out || `FAIL ${id} ${title}\n       no output, exit ${result.status}`);
  }
}
console.log(bad ? `queue test: ${bad} case(s) did not behave as stated${FAULT ? ` (driver fault planted: ${FAULT})` : ''}` : `queue test: every case behaved as stated${FAULT ? ` (driver fault planted: ${FAULT})` : ''}`);
process.exit(bad ? 1 : 0);
