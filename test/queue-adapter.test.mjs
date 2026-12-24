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
