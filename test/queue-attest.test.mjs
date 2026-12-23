// What counts as a staging run vouching for a commit. The clean record is shaped like the
// one GitHub returned for a real landing; each case changes one thing in it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { attest, attestIntent, attestPipeline, ownStatus, runIdOf, ACTIONS_APP } from '../queue/attest.mjs';

const SHA = 'd9f77d32dca42b8fdb36d3c0d30f825065a16ad8';
const OTHER = '1a16601c950d605470b29231ec18072e71a3bfb7';
const BRANCH = 'queue/group-d9f77d32dca4';
const actions = { id: ACTIONS_APP, slug: 'github-actions' };
const clean = () => ({
  sha: SHA,
  attempt: 1,
  groupRefs: { [BRANCH]: SHA },
  run: {
    id: 50882525634, path: '.github/workflows/50-env-staging.yml', event: 'workflow_dispatch', head_branch: BRANCH, head_sha: SHA,
    run_attempt: 1, check_suite_id: 137476037348, status: 'completed', conclusion: 'success', triggering_actor: { login: 'github-actions[bot]' },
  },
  checkRuns: [
    { name: 'exec / gate', conclusion: 'success', status: 'completed', app: actions, check_suite: { id: 137476037348 } },
    { name: 'exec / selftest', conclusion: 'success', status: 'completed', app: actions, check_suite: { id: 137476037348 } },
    // Another workflow's check on the same commit is not this run's business.
    { name: 'queue / drain', conclusion: 'success', status: 'completed', app: actions, check_suite: { id: 137803436909 } },
  ],
});
const refused = (change, pattern) => {
  const record = clean();
  change(record);
  const findings = attest(record);
  assert.ok(findings.some((finding) => pattern.test(finding)), `expected ${pattern}, got ${JSON.stringify(findings)}`);
};

test('one green staging run, started by the queue, on exactly this commit: vouched for', () => {
  assert.deepEqual(attest(clean()), []);
});

test('a staging failure followed by one green retry is still one green', () => {
  const record = clean();
  record.checkRuns.push({ name: 'exec / gate', conclusion: 'failure', status: 'completed', app: actions, check_suite: { id: 137000000001 } });
  assert.deepEqual(attest(record), []);
});

test('a run on another commit, of another workflow, or not a success does not vouch', () => {
  refused((r) => { r.run.head_sha = OTHER; }, /was on 1a16601/);
  refused((r) => { r.run.path = '.github/workflows/20-exec.yml'; }, /not of the staging workflow/);
  refused((r) => { r.run.conclusion = 'failure'; }, /not a success/);
  refused((r) => { r.run.status = 'in_progress'; r.run.conclusion = null; }, /not a success/);
  assert.match(attest({ ...clean(), run: null })[0], /no staging run/);
});

test('a run somebody started by hand, or by another event, or on another branch does not vouch', () => {
  refused((r) => { r.run.triggering_actor.login = 'someone'; }, /started by someone, not by a workflow/);
  refused((r) => { r.run.event = 'pull_request'; }, /pull_request event/);
  refused((r) => { r.run.head_branch = 'feature/x'; }, /not a group ref/);
  refused((r) => { r.groupRefs = { [BRANCH]: OTHER }; }, /has moved or is gone/);
  refused((r) => { r.groupRefs = {}; }, /has moved or is gone/);
});

test('a re-run keeps the run id, so the attempt must be the one the queue read', () => {
  refused((r) => { r.run.run_attempt = 2; }, /attempt 2; the queue read attempt 1/);
  refused((r) => { r.attempt = undefined; }, /no attempt was recorded/);
  refused((r) => { r.attempt = ''; }, /no attempt was recorded/);
});

test('the required checks: exactly one each from this run, from GitHub Actions, green, and no second green', () => {
  refused((r) => { r.checkRuns = r.checkRuns.filter((check) => check.name !== 'exec / selftest'); }, /"exec \/ selftest" 0 times/);
  refused((r) => { r.checkRuns.push({ ...r.checkRuns[0] }); }, /"exec \/ gate" 2 times/);
  refused((r) => { r.checkRuns[0].conclusion = 'failure'; }, /"exec \/ gate" from run \d+ is failure/);
  refused((r) => { r.checkRuns[0].check_suite.id = 1; }, /"exec \/ gate" 0 times/);
  refused((r) => { r.checkRuns.push({ name: 'exec / gate', conclusion: 'success', app: actions, check_suite: { id: 2 } }); }, /2 green "exec \/ gate"/);
  refused((r) => { r.checkRuns.push({ name: 'exec / gate', conclusion: 'success', app: { id: 7, slug: 'another-app' }, check_suite: { id: 3 } }); }, /also reported by another-app/);
});

test('the log must end with the intent to deploy this commit from this run and attempt', () => {
  const intent = { kind: 'intent', group_head: SHA, staging_run: 50882525634, staging_attempt: 1 };
  const asked = { sha: SHA, run: '50882525634', attempt: '1' };
  assert.deepEqual(attestIntent({ record: intent, ...asked }), []);
  assert.match(attestIntent({ record: { kind: 'landed' }, ...asked })[0], /a landed record, not with an intent/);
  assert.match(attestIntent({ record: null, ...asked })[0], /ends with nothing/);
  assert.match(attestIntent({ record: { ...intent, group_head: OTHER }, ...asked })[0], /intends to deploy 1a16601/);
  assert.match(attestIntent({ record: { ...intent, staging_run: 1 }, ...asked })[0], /names staging run 1/);
  assert.match(attestIntent({ record: { ...intent, staging_attempt: 2 }, ...asked })[0], /names attempt 2/);
  assert.match(attestIntent({ record: { ...intent, staging_attempt: undefined }, ...asked })[0], /names attempt \(none\)/);
});

test('a group whose pipeline is not main\'s did not run main\'s pipeline', () => {
  const main = { '.github': 'aaa', queue: 'bbb', src: 'ccc' };
  assert.deepEqual(attestPipeline({ group: { ...main, src: 'changed' }, main }), []);
  assert.match(attestPipeline({ group: { ...main, '.github': 'changed' }, main })[0], /\.github\/ in the group is not main's/);
  assert.match(attestPipeline({ group: { ...main, queue: 'changed' }, main })[0], /queue\/ in the group/);
  assert.equal(attestPipeline({ group: { src: 'ccc' }, main }).length, 2);
});

test('a `queue` status is the queue\'s own only if a drain run on main set it', () => {
  const status = { creator: { login: 'github-actions[bot]' }, target_url: 'https://github.com/o/r/actions/runs/50882439673' };
  const drain = { path: '.github/workflows/41-queue-drain.yml', head_branch: 'main', event: 'workflow_dispatch' };
  assert.equal(runIdOf(status.target_url), '50882439673');
  assert.equal(runIdOf(undefined), null);
  assert.equal(ownStatus({ status, run: drain }), true);
  assert.equal(ownStatus({ status, run: { ...drain, event: 'schedule' } }), true);
  assert.equal(ownStatus({ status, run: null }), false);
  assert.equal(ownStatus({ status: { creator: { login: 'someone' } }, run: drain }), false);
  assert.equal(ownStatus({ status, run: { ...drain, path: '.github/workflows/20-exec.yml' } }), false);
  assert.equal(ownStatus({ status, run: { ...drain, head_branch: 'feature/x' } }), false);
  assert.equal(ownStatus({ status, run: { ...drain, event: 'pull_request' } }), false);
});
