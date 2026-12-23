// Lanes: two queues in one repository must not be able to name the same ref, and the git
// plumbing must refuse a push outside its own lane before anything is sent.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { LANES, laneNamed, owns, overlaps, groupBranch, otherLanes } from '../queue/lanes.mjs';
import { Git, REFS } from '../queue/git.mjs';
import { config } from '../queue/driver.mjs';
import { attest, attestPipeline, ownStatus, ACTIONS_APP } from '../queue/attest.mjs';

test('the main lane is what the queue has always been', () => {
  assert.deepEqual(LANES.main.refs, { branch: 'refs/heads/main', production: 'refs/tags/production', log: 'refs/queue/log', halt: 'refs/queue/halt', groupPrefix: 'refs/heads/queue/group-' });
  assert.deepEqual(REFS, { main: 'refs/heads/main', production: 'refs/tags/production', log: 'refs/queue/log', halt: 'refs/queue/halt', groupPrefix: 'refs/heads/queue/group-' });
  assert.equal(LANES.main.status, 'queue');
  assert.deepEqual(config().protectedPaths, ['.github/', 'queue/']);
  assert.equal(laneNamed(undefined), LANES.main);
  assert.equal(laneNamed(''), LANES.main);
  assert.throws(() => laneNamed('staging'), /unknown lane/);
});

test('no lane can name a ref of another, or a ref under another\'s group prefix', () => {
  assert.deepEqual(overlaps(), []);
  for (const lane of Object.values(LANES)) {
    for (const other of otherLanes(lane)) {
      for (const ref of [other.refs.branch, other.refs.production, other.refs.log, other.refs.halt, `${other.refs.groupPrefix}0123456789ab`]) assert.ok(!owns(lane, ref), `${lane.name} owns ${ref}`);
    }
    for (const ref of [lane.refs.branch, lane.refs.production, lane.refs.log, lane.refs.halt, `${lane.refs.groupPrefix}0123456789ab`]) assert.ok(owns(lane, ref), `${lane.name} does not own ${ref}`);
    assert.ok(!owns(lane, 'refs/heads/agent/some-branch') && !owns(lane, 'refs/tags/v1'));
  }
  // The check itself can fail: two lanes on one branch, or one prefix inside the other.
  const clash = { ...LANES.lab, name: 'clash', refs: { ...LANES.lab.refs, branch: 'refs/heads/main' }, branch: 'main' };
  assert.ok(overlaps([LANES.main, clash]).length > 0);
  const nested = { ...LANES.lab, name: 'nested', refs: { ...LANES.lab.refs, groupPrefix: 'refs/heads/queue/group-lab-' } };
  assert.ok(overlaps([LANES.main, nested]).some((finding) => /groupPrefix/.test(finding)));
});

test('a group branch is recognised by its own lane only', () => {
  assert.ok(groupBranch(LANES.main).test('queue/group-d9f77d32dca4'));
  assert.ok(!groupBranch(LANES.main).test('queue/lab/group-d9f77d32dca4'));
  assert.ok(groupBranch(LANES.lab).test('queue/lab/group-d9f77d32dca4'));
  assert.ok(!groupBranch(LANES.lab).test('queue/group-d9f77d32dca4'));
  assert.ok(!groupBranch(LANES.lab).test('queue/lab/group-d9f77d32dca4/x'));
});

test('a push to a ref outside the lane is refused before git is run; the lane\'s own refs go through', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-lanes-'));
  const git = (cwd, ...args) => { const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@example.invalid', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@example.invalid' } }); assert.equal(result.status, 0, result.stderr); return result.stdout.trim(); };
  git(dir, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
  git(dir, 'clone', '-q', path.join(dir, 'origin.git'), 'clone');
  const clone = path.join(dir, 'clone');
  fs.writeFileSync(path.join(clone, 'a.txt'), 'a\n');
  git(clone, 'add', 'a.txt');
  git(clone, 'commit', '-q', '-m', 'base');
  const head = git(clone, 'rev-parse', 'HEAD');
  const remote = (ref) => git(path.join(dir, 'origin.git'), 'for-each-ref', '--format=%(objectname)', ref);
  for (const lane of Object.values(LANES)) {
    const own = new Git(clone, process.env, lane);
    for (const other of otherLanes(lane)) {
      for (const ref of [other.refs.branch, other.refs.production, other.refs.log, other.refs.halt, `${other.refs.groupPrefix}${head.slice(0, 12)}`]) {
        const was = remote(ref);
        assert.throws(() => own.push([{ ref, to: head }]), new RegExp(`the ${lane.name} lane may not write`));
        assert.throws(() => own.push([{ ref, to: null }]), /may not write/, 'a deletion is a write');
        // One foreign ref refuses the whole push, the lane's own refs in it included.
        assert.throws(() => own.push([{ ref: lane.refs.log, to: head }, { ref, to: head }], { atomic: true }), /may not write/);
        assert.equal(remote(ref), was, `${ref} was written by the ${lane.name} lane`);
      }
    }
    assert.equal(remote(lane.refs.log), '', 'a refused push sent nothing');
    assert.ok(own.push([{ ref: `${lane.refs.groupPrefix}${head.slice(0, 12)}`, to: head }]).ok);
    assert.equal(remote(`${lane.refs.groupPrefix}${head.slice(0, 12)}`), head);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

const SHA = 'd9f77d32dca42b8fdb36d3c0d30f825065a16ad8';
const actions = { id: ACTIONS_APP, slug: 'github-actions' };
const record = (branch) => ({
  sha: SHA, attempt: 1, groupRefs: { [branch]: SHA },
  run: { id: 1, path: '.github/workflows/50-env-staging.yml', event: 'workflow_dispatch', head_branch: branch, head_sha: SHA, run_attempt: 1, check_suite_id: 7, status: 'completed', conclusion: 'success', triggering_actor: { login: 'github-actions[bot]' } },
  checkRuns: ['exec / gate', 'exec / selftest'].map((name) => ({ name, conclusion: 'success', status: 'completed', app: actions, check_suite: { id: 7 } })),
});

test('a staging run on one lane\'s group ref vouches in that lane and in no other', () => {
  assert.deepEqual(attest({ ...record('queue/lab/group-d9f77d32dca4'), lane: LANES.lab }), []);
  assert.deepEqual(attest({ ...record('queue/group-d9f77d32dca4'), lane: LANES.main }), []);
  assert.ok(attest({ ...record('queue/lab/group-d9f77d32dca4'), lane: LANES.main }).some((finding) => /not a group ref of the queue/.test(finding)));
  assert.ok(attest({ ...record('queue/lab/group-d9f77d32dca4') }).some((finding) => /not a group ref of the queue/.test(finding)), 'with no lane named, the main lane is meant');
  assert.ok(attest({ ...record('queue/group-d9f77d32dca4'), lane: LANES.lab }).some((finding) => /not a group ref of the queue's lab lane/.test(finding)));
});

test('the lab lane\'s pipeline: its workflows are its branch\'s, or (for a reset) those of the branch it follows; its queue code is its own', () => {
  const paths = LANES.lab.pipelinePaths;
  const lab = { '.github': 'w1', queue: 'q1' };
  const main = { '.github': 'w2', queue: 'q2' };
  assert.deepEqual(attestPipeline({ group: { '.github': 'w1', queue: 'changed' }, main: lab, also: main, paths, branch: 'lab' }), []);
  assert.deepEqual(attestPipeline({ group: main, main: lab, also: main, paths, branch: 'lab' }), []);
  assert.deepEqual(attestPipeline({ group: main, main: null, also: main, paths, branch: 'lab' }), [], 'before the lane has a branch');
  assert.match(attestPipeline({ group: { '.github': 'w3', queue: 'q1' }, main: lab, also: main, paths, branch: 'lab' })[0], /\.github\/ in the group is not lab's/);
  // The main lane is as strict as it was: both trees, and only main's.
  assert.equal(attestPipeline({ group: { '.github': 'w2', queue: 'changed' }, main }).length, 1);
  assert.equal(attestPipeline({ group: lab, main, also: null }).length, 2);
});

test('a lane\'s status is its own only from a drain run on a branch that may drive that lane', () => {
  const status = { creator: { login: 'github-actions[bot]' } };
  const drain = (branch) => ({ path: '.github/workflows/41-queue-drain.yml', head_branch: branch, event: 'workflow_dispatch' });
  assert.ok(ownStatus({ status, run: drain('main') }));
  assert.ok(!ownStatus({ status, run: drain('lab') }), 'a drain on lab never vouches for the main lane');
  assert.ok(ownStatus({ status, run: drain('main'), lane: LANES.lab }));
  assert.ok(ownStatus({ status, run: drain('lab'), lane: LANES.lab }));
  assert.ok(!ownStatus({ status, run: drain('agent/x'), lane: LANES.lab }));
});
