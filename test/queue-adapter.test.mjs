// The real adapter, queue/forge-github.mjs, over a stand-in for GitHub (queue/github-stub.mjs): what
// it does with answers the stand-in forge never gave it. Each test is one answer GitHub can give and
// what the driver must then be told. `inject` plants the answer on the `gh` call itself.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Lab } from '../queue/lab.mjs';
import { LANES } from '../queue/lanes.mjs';
import { isInfra } from '../queue/failure.mjs';

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-adapter-'));
const file = (name) => ({ [`files/${name}.txt`]: `${name}\n` });
let made = 0;
const estate = async () => {
  const lab = await Lab.make(work, `a${++made}`, { lane: LANES.main, adapter: 'github' });
  return { lab, forge: lab.forgeFor(LANES.main), stub: lab.stub };
};
const failure = async (work_) => { try { await work_(); return null; } catch (error) { return error; } };
test.after(() => fs.rmSync(work, { recursive: true, force: true }));

test('taking a label off: 404 is the state asked for; a server error is the platform\'s, and is not swallowed', async () => {
  const { lab, forge, stub } = await estate();
  const n = lab.pr('feat: one', file('one'));
  stub.inject(/-X DELETE .*labels\/queue$/, { status: 502 });
  const error = await failure(() => forge.label(n, { add: ['queue:ejected'], remove: ['queue'] }));
  assert.ok(isInfra(error), `a 502 on the DELETE must reach the driver as the platform failing, got ${error}`);
  assert.equal(error.what, 'forge-unavailable');
  assert.deepEqual(lab.labels(n), ['queue'], 'nothing was added once the removal failed');
  stub.inject(/-X DELETE .*labels\/not-there$/, { status: 404 });
  await forge.label(n, { add: ['queue:ejected'], remove: ['not-there', 'queue'] });
  assert.deepEqual(lab.labels(n), ['queue:ejected']);
  stub.inject(/-X DELETE /, { status: 403 });
  const refused = await failure(() => forge.label(n, { remove: ['queue:ejected'] }));
  assert.ok(refused && !isInfra(refused), 'a refusal is an answer, and an error, not the platform');
});

test('a check that was cancelled, timed out or went stale has not reported; only failure is a verdict', async () => {
  const { lab, forge } = await estate();
  const n = lab.pr('feat: one', file('one'), { checks: { gate: 'cancelled', selftest: 'timed_out', other: 'stale', more: 'failure', fine: 'success', busy: 'pending' } });
  assert.deepEqual(await forge.checks(lab.forge.prs.get(n).head), { gate: 'pending', selftest: 'pending', other: 'pending', more: 'failure', fine: 'success', busy: 'pending' });
});

test('the risk rule that could not ask the forge is nobody\'s no', async () => {
  const { lab, forge } = await estate();
  const n = lab.pr('feat: one', file('one'), { approvals: 0, tier: 1 });
  assert.deepEqual([(await forge.risk(n)).ok, (await forge.risk(n)).class], [false, 'change']);
  lab.forge.plant('risk');
  const said = await forge.risk(n);
  assert.deepEqual([said.ok, Boolean(said.unknown), said.class], [false, true, undefined]);
});

test('a start that is refused is an answer; a start that is not answered may have been accepted, and is never repeated', async () => {
  const { lab, forge, stub } = await estate();
  lab.change('queue/group-aaaaaaaaaaaa', file('x'));
  const ref = 'refs/heads/queue/group-aaaaaaaaaaaa';
  const starts = () => stub.asked.filter((words) => words.startsWith('workflow run')).length;
  // Refused, in the words seen on 2026-12-21: nothing was started, and the adapter says so once.
  stub.inject(/^workflow run/, { status: 404, words: 'workflow 50-env-staging.yml not found on the default branch' });
  const refused = await failure(() => forge.validate({ ref }));
  assert.deepEqual([refused.what, refused.again, starts()], ['dispatch-refused', true, 1]);
  // Not answered, and accepted all the same: the run is found, and nothing is started a second time.
  stub.inject(/^workflow run/, { status: 502, applied: true });
  const said = await forge.validate({ ref });
  assert.deepEqual([said.ok, starts(), lab.forge.calls.validate.filter((call) => call.run).length], [true, 2, 1]);
  // Not answered, and not accepted: no run appears, and that is not "ask again beside it".
  stub.inject(/^workflow run/, { status: 502 });
  const lost = await failure(() => forge.validate({ ref }));
  assert.deepEqual([lost.what, lost.again, starts()], ['run-not-started', false, 3]);
});

test('a poll that fails while the run goes on is not the end of the wait', async () => {
  // Seen 2026-12-23: a watch of a run exited 1 while the run was in progress, and the run then succeeded.
  const { lab, forge, stub } = await estate();
  lab.change('queue/group-bbbbbbbbbbbb', file('y'));
  stub.inject(/actions\/workflows\/.*\/runs/, { status: 502, times: 7 });
  const said = await forge.validate({ ref: 'refs/heads/queue/group-bbbbbbbbbbbb' });
  assert.equal(said.ok, true, JSON.stringify(said));
  assert.equal(lab.forge.calls.validate.filter((call) => call.run).length, 1, 'one run, however many polls failed');
});

test('a `gh` that does not answer in time is the platform not answering', async () => {
  const { lab, forge, stub } = await estate();
  const n = lab.pr('feat: one', file('one'));
  stub.inject(/-X POST .*issues\/\d+\/comments /, { status: 124, words: 'gh api: no answer in 120 seconds (timeout)' });
  const error = await failure(() => forge.comment(n, 'hello', 'key'));
  assert.ok(isInfra(error) && error.what === 'forge-unavailable', String(error));
});

test('what production serves: asked six times at most, and no answer is null, not a commit', async () => {
  const { lab, forge, stub } = await estate();
  const head = lab.main();
  assert.equal(await forge.productionServing(LANES.main, { expect: head }), head);
  lab.forge.plant('productionServing', { times: 99 });
  const before = stub.fetched;
  assert.equal(await forge.productionServing(LANES.main, { expect: head }), null);
  assert.equal(stub.fetched - before, 6);
});

test('reads the adapter used to swallow: a group ref, and the run behind a status, that could not be read are the platform, not tampering', async () => {
  const { lab, forge, stub } = await estate();
  lab.change('queue/group-cccccccccccc', file('z'));
  const ref = 'refs/heads/queue/group-cccccccccccc';
  // The staging run passes; the read of where the group ref is now fails, five times over.
  stub.inject(/git\/ref\/heads\/queue\/group-cccccccccccc/, { status: 502, times: 5 });
  const error = await failure(() => forge.validate({ ref }));
  assert.ok(isInfra(error) && error.what === 'forge-unavailable', `a failed read must not come out as "the group ref has moved or is gone": ${error}`);
  // Gone is an answer, and the attestation says what it means.
  stub.inject(/git\/ref\/heads\/queue\/group-cccccccccccc/, { status: 404 });
  const said = await forge.validate({ ref });
  assert.ok(said.ok && said.unattested.some((finding) => /moved or is gone/.test(finding)), JSON.stringify(said.unattested));
  // The queue's own status links to the drain's run. If that run cannot be read, the status is not called foreign.
  const sha = lab.main();
  await forge.setStatus(sha, 'queue', 'success', 'validated');
  assert.deepEqual((await forge.statuses(sha, 'queue')).map((status) => status.ours), [true]);
  stub.inject(/actions\/runs\/777$/, { status: 502, times: 5 });
  const unread = await failure(() => forge.statuses(sha, 'queue'));
  assert.ok(isInfra(unread), `a failed read of the run behind a status must not make the status foreign: ${unread}`);
});

test('a report that could not be downloaded is not a run with no report', async () => {
  const { lab, forge, stub } = await estate();
  lab.change('queue/group-dddddddddddd', file('w'));
  const ref = 'refs/heads/queue/group-dddddddddddd';
  stub.inject(/^run download /, { status: 502, times: 2 });
  assert.equal((await forge.validate({ ref })).ok, true, 'tried again, and read');
  stub.inject(/^run download /, { status: 0, words: 'error connecting to api.github.com', times: 3 });
  const error = await failure(() => forge.validate({ ref }));
  assert.ok(isInfra(error) && error.what === 'forge-unavailable' && !error.suspect, `not runner-lost, which is what makes a group a suspect: ${error?.what}`);
  // No report at all is a fact about the run, and is said at once.
  lab.forge.plant('validate', { what: 'runner-lost' });
  const lost = await forge.validate({ ref });
  assert.deepEqual([lost.ok, lost.what], [false, 'runner-lost']);
});

test('a run the adapter gave up on: the cancel is asked for, and its failing is said', async () => {
  const { lab, forge, stub } = await estate();
  lab.change('queue/group-eeeeeeeeeeee', file('v'));
  lab.forge.plant('validate', { what: 'run-timeout' });
  stub.inject(/^run cancel /, { status: 502 });
  const said = await forge.validate({ ref: 'refs/heads/queue/group-eeeeeeeeeeee' });
  assert.deepEqual([said.ok, said.what], [false, 'run-timeout']);
  assert.match(said.detail, /could not be cancelled: it is still going/);
});

test('a started run is waited for three minutes by the clock, however slow each look is', async () => {
  const { lab, forge, stub } = await estate();
  lab.change('queue/group-ffffffffffff', file('u'));
  stub.inject(/^workflow run/, { status: 502 });
  stub.inject(/actions\/workflows\/.*\/runs/, { status: 502, times: 100000 });
  const began = stub.now();
  const error = await failure(() => forge.validate({ ref: 'refs/heads/queue/group-ffffffffffff' }));
  assert.equal(error.what, 'run-not-started');
  const minutes = (stub.now() - began) / 60000;
  assert.ok(minutes >= 3 && minutes < 5, `waited ${minutes.toFixed(1)} minutes of the stub's clock; a look that fails takes 50 seconds of its own`);
});

test('words with no status in them are the platform, for a comment and for a read', async () => {
  const { lab, forge, stub } = await estate();
  const n = lab.pr('feat: one', file('one'));
  stub.inject(/-X POST .*issues\/\d+\/comments /, { status: 0, words: 'error connecting to api.github.com' });
  assert.ok(isInfra(await failure(() => forge.comment(n, 'hello', 'key'))));
  stub.inject(/pulls\/\d+$/, { status: 403, words: 'API rate limit exceeded for installation ID 1.', times: 2 });
  assert.equal((await forge.pr(n)).state, 'open', 'a rate limit is asked through, not thrown as an answer');
});

test('a report that is there and is not JSON says nothing, and does not end the driver', async () => {
  const { lab, forge } = await estate();
  lab.change('queue/group-abababababab', file('t'));
  lab.forge.plant('validate', { what: 'report-unreadable' });
  const said = await forge.validate({ ref: 'refs/heads/queue/group-abababababab' });
  assert.deepEqual([said.ok, said.class, said.what], [false, 'infra', 'runner-lost']);
});

test('a refusal to read the group ref (403) is an answer, and not the answer "it is gone"', async () => {
  const { lab, forge, stub } = await estate();
  lab.change('queue/group-cdcdcdcdcdcd', file('s'));
  stub.inject(/git\/ref\/heads\/queue\/group-cdcdcdcdcdcd/, { status: 403 });
  const error = await failure(() => forge.validate({ ref: 'refs/heads/queue/group-cdcdcdcdcdcd' }));
  assert.ok(error && !isInfra(error) && /HTTP 403/.test(error.message), `a permission that was taken away must show as GitHub's words, not as a group ref that moved: ${error}`);
});
