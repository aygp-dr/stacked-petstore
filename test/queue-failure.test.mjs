// What a run that did not pass says: a verdict on the change, or nothing about it
// (queue/failure.mjs). The job and step shapes are the ones GitHub returned for failed runs
// of this repository's staging and production workflows; each case names the one it is.
// Two shapes have not been seen here and are written from the documented fields: a run whose
// runner was lost, and one whose verify job failed while installing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyStaging, classifyDeploy, classOf, asInfra, InfraError, isInfra, serverSide, answered, INFRA } from '../queue/failure.mjs';
import { VERDICTS } from '../queue/names.mjs';

const ok = (name) => ({ name, conclusion: 'success' });
const failed = (name) => ({ name, conclusion: 'failure' });
const job = (name, conclusion, steps = []) => ({ name, status: 'completed', conclusion, steps });
const S = VERDICTS.staging;
const P = VERDICTS.production;
const staging = (fields) => classifyStaging({ names: S, jobs: [], ...fields });
const deploy = (fields) => classifyDeploy({ names: P, ...fields });
const pick = (said) => [said.ok, said.class, said.what || said.stage];

test('staging: a green run with a PASS report passes', () => {
  assert.deepEqual(pick(staging({ run: { id: 1, conclusion: 'success' }, verdict: { verdict: 'PASS' } })), [true, undefined, undefined]);
});

test('staging: the gate reported FAIL at a stage: a verdict, whatever else the run did', () => {
  // The shape of staging runs 50380411747 and 50383274094 (2026-12-18): report FAIL at budget, both jobs failed.
  const jobs = [job(S.selftestJob, 'failure', [failed(S.selftestStep)]), job('exec / gate', 'failure', [failed('Run ./.github/actions/validate-group')])];
  assert.deepEqual(pick(staging({ run: { id: 2, conclusion: 'failure' }, jobs, verdict: { verdict: 'FAIL', stage: 'budget' } })), [false, 'change', 'budget']);
});

test('staging: no report at all is the platform, whatever the run concluded', () => {
  for (const conclusion of ['failure', 'cancelled', 'startup_failure', null]) {
    assert.deepEqual(pick(staging({ run: { id: 3, conclusion }, verdict: null })), [false, 'infra', 'runner-lost'], String(conclusion));
  }
});

test('staging: the driver gave up waiting: the platform, and not to be started again beside itself', () => {
  const said = staging({ run: { id: 4, conclusion: 'timed-out' }, verdict: null });
  assert.deepEqual(pick(said), [false, 'infra', 'run-timeout']);
  assert.equal(INFRA[said.what].again, false);
});

test('staging: the gate passed and the selftest step itself failed: a verdict', () => {
  const jobs = [job('exec / gate', 'success', [ok('the gate, on exactly this commit')]), job(S.selftestJob, 'failure', [ok('Run npm ci'), failed(S.selftestStep)])];
  assert.deepEqual(pick(staging({ run: { id: 5, conclusion: 'failure' }, jobs, verdict: { verdict: 'PASS' } })), [false, 'change', 'selftest']);
});

test('staging: the gate passed and the selftest job stopped anywhere else: the platform', () => {
  const stopped = [
    [job(S.selftestJob, 'failure', [failed('Run npm ci')])],                                   // the install failed
    [job(S.selftestJob, 'cancelled', [{ name: S.selftestStep, conclusion: 'cancelled' }])],   // cancelled under it
    [job(S.selftestJob, 'failure', [{ name: S.selftestStep, conclusion: null }])],            // lost: no step concluded
    [],                                                                                        // the job cannot be read
  ];
  for (const jobs of stopped) assert.deepEqual(pick(staging({ run: { id: 6, conclusion: 'failure' }, jobs, verdict: { verdict: 'PASS' } })), [false, 'infra', 'runner-lost']);
});

const first = (report) => deploy({ run: { id: 7, conclusion: 'failure' }, jobs: [job('production / build', 'success'), job('production / deploy', 'success'), job(P.verifyJob, 'failure', [ok('Run npm ci'), failed(P.servedStep)])], report });
const WANT = 'aaaa 7 1';

test('production: the commit\'s own smoke or e2e step failed: a verdict', () => {
  for (const step of P.verdictSteps.filter((name) => name !== P.servedStep)) {
    const jobs = [job('production / build', 'success'), job('production / deploy', 'success'), job(P.verifyJob, 'failure', [ok(P.servedStep), failed(step)])];
    assert.deepEqual(pick(deploy({ run: { id: 7, conclusion: 'failure' }, jobs })), [false, 'change', 'production'], step);
  }
});

test('production: the step that asks what production serves failed: its report says which of three things happened', () => {
  // The step's conclusion alone is the shape of deploy run 50382350741 (2026-12-18). What it was answered is in
  // the report; the four reports here are built to the documented shape, none has been produced by a real run yet.
  assert.deepEqual(pick(first({ want: WANT, served: 'bbbb 7 1' })), [false, 'change', 'production'], 'this run and attempt, another commit: the build is wrong');
  assert.deepEqual(pick(first({ want: WANT, served: 'cccc 3 1' })), [false, 'infra', 'deploy-unconfirmed'], 'an earlier run: the deploy never took');
  assert.deepEqual(pick(first({ want: WANT, served: 'aaaa 7 2' })), [false, 'infra', 'deploy-unconfirmed'], 'another attempt of this run');
  assert.deepEqual(pick(first({ want: WANT, served: 'unreadable' })), [false, 'infra', 'observation-unavailable'], 'nobody answered');
});

test('production: that step failed and its report is missing, or in words nobody knows: not a verdict', () => {
  for (const report of [null, undefined, {}, { want: WANT }, { served: 'bbbb 7 1' }, { want: WANT, served: '' }, { want: WANT, served: 'bbbb' }, { want: 'aaaa', served: 'bbbb 7 1' }, { want: WANT, served: WANT }, { want: 7, served: 8 }]) {
    assert.deepEqual(pick(first(report)), [false, 'infra', 'deploy-incomplete'], JSON.stringify(report));
  }
});

test('production: the build job refused the commit: nothing was verified, the platform', () => {
  // The shape of deploy run 50670043332 (2026-12-20): build failed at "this commit is what the mode is for"; deploy and verify skipped.
  const jobs = [job('production / build', 'failure', [failed('this commit is what the mode is for')]), job('production / deploy', 'skipped'), job(P.verifyJob, 'skipped')];
  assert.deepEqual(pick(deploy({ run: { id: 8, conclusion: 'failure' }, jobs })), [false, 'infra', 'deploy-incomplete']);
});

test('production: the deploy step failed, the verify job failed while installing, the run was cancelled or timed out: the platform', () => {
  const deployFailed = [job('production / build', 'success'), job('production / deploy', 'failure', [failed('Run actions/deploy-pages')]), job(P.verifyJob, 'skipped')];
  const installFailed = [job('production / build', 'success'), job('production / deploy', 'success'), job(P.verifyJob, 'failure', [failed('Run npm ci')])];
  assert.deepEqual(pick(deploy({ run: { id: 9, conclusion: 'failure' }, jobs: deployFailed })), [false, 'infra', 'deploy-incomplete']);
  assert.deepEqual(pick(deploy({ run: { id: 9, conclusion: 'failure' }, jobs: installFailed })), [false, 'infra', 'deploy-incomplete']);
  assert.deepEqual(pick(deploy({ run: { id: 9, conclusion: 'cancelled' }, jobs: [] })), [false, 'infra', 'deploy-incomplete']);
  assert.deepEqual(pick(deploy({ run: { id: 9, conclusion: 'timed-out' }, jobs: [] })), [false, 'infra', 'run-timeout']);
});

test('the lab lane\'s mock production is read by its own step names', () => {
  const L = VERDICTS.labProduction;
  const jobs = [job(L.verifyJob, 'failure', [failed(L.servedStep)])];
  const report = { want: 'aaaa 9 1', served: 'bbbb 9 1' };
  assert.deepEqual(pick(classifyDeploy({ run: { id: 10, conclusion: 'failure' }, jobs, names: L, report })), [false, 'change', 'production']);
  // The public site's names do not blame anything in the mock, and the reverse.
  assert.deepEqual(pick(classifyDeploy({ run: { id: 10, conclusion: 'failure' }, jobs, names: P, report })), [false, 'infra', 'deploy-incomplete']);
});

test('staging: a report that names no stage is a gate that did not finish, not a verdict', () => {
  // `no-verdict` is what queue/verdict.mjs writes when the gate's log has no result line.
  for (const verdict of [{}, { verdict: 'FAIL', stage: 'no-verdict' }, { verdict: 'FAIL', stage: null }, { verdict: 'pass' }]) {
    assert.deepEqual(pick(staging({ run: { id: 12, conclusion: 'failure' }, verdict })), [false, 'infra', 'runner-lost'], JSON.stringify(verdict));
  }
});

test('a result nobody classified is the platform\'s: not knowing is not a verdict', () => {
  assert.equal(classOf({ ok: false }), 'infra');
  assert.equal(classOf({ ok: false, class: 'something-else' }), 'infra');
  assert.equal(classOf({ ok: false, class: 'change' }), 'change');
  const error = asInfra({ ok: false, stage: 'e2e', run: 11 }, 'staging');
  assert.ok(isInfra(error));
  assert.deepEqual([error.what, error.where, error.run, error.again], ['unclassified', 'staging', 11, false]);
  assert.throws(() => new InfraError('no-such-thing', 'x'), /unknown infra failure/);
});

test('a `gh` failure is an answer only when it says so: an explicit 4xx that is no rate limit. Everything else is the platform', () => {
  for (const words of ['gh: Not Found (HTTP 404)', 'HTTP 422: Unprocessable Entity', 'gh: Resource not accessible by integration (HTTP 403)', 'could not create workflow dispatch event: HTTP 404: workflow x.yml not found on the default branch']) {
    assert.equal(answered(words), true, words);
    assert.equal(serverSide(words), false, words);
  }
  for (const words of ['HTTP 502: Bad Gateway', 'HTTP 503', 'gh: API rate limit exceeded for installation ID 1. (HTTP 403)', 'gh: You have exceeded a secondary rate limit (HTTP 403)', 'HTTP 429: too many requests', 'dial tcp: i/o timeout',
    'error connecting to api.github.com', 'Post "https://api.github.com/graphql": dial tcp: lookup api.github.com: no such host', 'unexpected EOF', 'connection reset by peer', 'tls: handshake failure', 'words nobody has seen before', '']) {
    assert.equal(answered(words), false, words);
    assert.equal(serverSide(words), true, words);
  }
});

test('a run the driver gave up on and could not cancel is said to be still going', () => {
  assert.match(staging({ run: { id: 4, conclusion: 'timed-out', cancelled: false }, verdict: null }).detail, /could not be cancelled: it is still going/);
  assert.match(staging({ run: { id: 4, conclusion: 'timed-out', cancelled: true }, verdict: null }).detail, /was cancelled/);
});
