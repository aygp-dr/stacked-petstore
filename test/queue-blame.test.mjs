// Three values, and only one of them blames (queue/failure.mjs). Every answer the driver judges is
// pass, fail or unknown, and only a fail may cost a change anything.
//
// The rule is held in three places here:
//   the reading of an answer: nothing but an explicit fail reads as fail;
//   Driver.eject: a blaming reason with any other answer is refused before anything is done;
//   the source of queue/driver.mjs: every place it ejects is listed below, with the answer it
//     hands over. A new place that is not on the list fails this test until someone has said
//     what answer it stands on.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { VERDICT, verdictOf, blames, pass, fail, unknown, checkWord, readRisk, classifyStaging, classifyDeploy } from '../queue/failure.mjs';
import { Driver, BLAME, WITHDRAWN, LABEL } from '../queue/driver.mjs';
import { VERDICTS } from '../queue/names.mjs';

const NOT_FAIL = [undefined, null, 'no', 0, {}, { ok: true }, { ok: false }, { ok: false, class: 'infra' }, { ok: false, class: 'something-new' }, { ok: false, unknown: true }, { ok: false, class: 'change', unknown: true },
  { verdict: 'unknown' }, { verdict: 'pass' }, { verdict: 'a-word-nobody-knows' }, pass(), unknown()];

test('nothing but an explicit fail reads as fail', () => {
  for (const answer of NOT_FAIL) assert.equal(blames(answer), false, JSON.stringify(answer));
  // A word that every object answers to is none of the three: it is unknown, not "something else".
  for (const word of ['constructor', 'toString', 'hasOwnProperty', '__proto__', 'valueOf']) assert.equal(verdictOf({ verdict: word }), VERDICT.unknown, word);
  assert.equal(verdictOf({ ok: true }), VERDICT.pass);
  assert.equal(verdictOf(pass()), VERDICT.pass);
  for (const answer of [{ ok: false, class: 'change' }, fail(), fail({ failed: ['gate'] })]) assert.equal(verdictOf(answer), VERDICT.fail, JSON.stringify(answer));
  for (const answer of [undefined, {}, { ok: false }, { ok: false, class: 'infra' }, { ok: false, unknown: true }, { verdict: 'nonsense' }]) assert.equal(verdictOf(answer), VERDICT.unknown, JSON.stringify(answer));
});

test('what a forge reports is read into the three values, and a shape nobody knows is unknown', () => {
  // A check run: only `failure` is a verdict.
  assert.equal(checkWord({ status: 'completed', conclusion: 'failure' }), 'failure');
  for (const conclusion of ['success', 'skipped', 'neutral']) assert.equal(checkWord({ status: 'completed', conclusion }), 'success');
  for (const run of [{ status: 'queued' }, { status: 'in_progress', conclusion: null }, ...['cancelled', 'timed_out', 'stale', 'action_required', 'startup_failure', 'a-new-word', null].map((conclusion) => ({ status: 'completed', conclusion })), {}, undefined]) {
    assert.equal(checkWord(run), 'pending', JSON.stringify(run));
  }
  // The risk rule: exit 1 is a no; anything but 0 and 1 is nobody's answer.
  assert.equal(verdictOf(readRisk({ status: 0, stdout: 'risk: PASS' })), VERDICT.pass);
  assert.equal(verdictOf(readRisk({ status: 1, stdout: 'risk: high: paths\npeople required: 2; have 0\nrisk: FAIL, 2 more people must approve commit abc1234' })), VERDICT.fail);
  for (const status of [2, 3, 124, 137, null, undefined]) assert.equal(verdictOf(readRisk({ status, stderr: 'gh: Bad Gateway (HTTP 502)' })), VERDICT.unknown, String(status));
  // Exit 1 is also how Node ends on an uncaught exception: without the rule's own line it is nobody's no. And a yes needs its line too.
  for (const said of [{ status: 1, stdout: '', stderr: 'SyntaxError: Unexpected token' }, { status: 1, stdout: 'risk: high' }, { status: 1, stdout: 'risk: PASS' }, { status: 0, stdout: '' }, { status: 0, stdout: 'risk: FAIL' }]) {
    assert.equal(verdictOf(readRisk(said)), VERDICT.unknown, JSON.stringify(said));
  }
  // A staging report that does not say FAIL at a named stage is not a verdict.
  for (const verdict of [null, {}, { verdict: 'FAIL' }, { verdict: 'FAIL', stage: 'no-verdict' }, { verdict: 'FAIL', stage: '' }, { verdict: 'pass' }, { verdict: 'ERROR', stage: 'e2e' }]) {
    assert.equal(verdictOf(classifyStaging({ run: { id: 1, conclusion: 'failure' }, verdict, names: VERDICTS.staging })), VERDICT.unknown, JSON.stringify(verdict));
  }
  assert.equal(verdictOf(classifyStaging({ run: { id: 1, conclusion: 'failure' }, verdict: { verdict: 'FAIL', stage: 'e2e' }, names: VERDICTS.staging })), VERDICT.fail);
  // A production run with no jobs anybody can read, or a report with words nobody knows, is not a verdict.
  for (const conclusion of ['failure', 'cancelled', 'startup_failure', 'a-new-word', null]) assert.equal(verdictOf(classifyDeploy({ run: { id: 1, conclusion }, jobs: [], names: VERDICTS.production })), VERDICT.unknown, String(conclusion));
});

test('eject refuses a blaming reason that does not stand on a fail, and a reason nobody listed', async () => {
  const member = { number: 7, head: 'a'.repeat(40) };
  for (const reason of Object.keys(BLAME)) {
    for (const answer of NOT_FAIL) await assert.rejects(Driver.prototype.eject.call({}, member, reason, {}, answer), /not fail\. Only a fail may cost a change anything/, `${reason} on ${JSON.stringify(answer)}`);
  }
  await assert.rejects(Driver.prototype.eject.call({}, member, 'a-new-reason', {}, fail()), /no such reason/);
});

test('every reason is one kind or the other, and every blaming reason has its label', () => {
  assert.deepEqual(Object.keys(BLAME).filter((reason) => WITHDRAWN.includes(reason)), []);
  const outcome = [LABEL.ejected, LABEL.conflict, LABEL.needsOwner, LABEL.held];
  for (const [reason, labels] of Object.entries(BLAME)) assert.ok(labels.length === 1 && outcome.includes(labels[0]), reason);
});

// Every place queue/driver.mjs ejects: the reason it gives, as written, and the answer it hands over, as written.
// `why` and `answer` in the last row are set a few lines above it, in withdrawn(): a withdrawal carries no
// answer and needs none; `checks` and `risk` there carry a fail built from the answer that was read.
const SITES = [
  ["'checks'", 'checks'],                                     // admit: a check on the head concluded in failure
  ["'risk'", 'risk'],                                         // admit: the risk rule exited 1
  ["'stacked'", 'fail({ carried: carried.map((other) => other.number) })'],   // admit: commits of another open pull request, read from git
  ["'needs-owner'", 'fail({ paths: guarded })'],              // admit: the pipeline's own files, read from git
  ["'needs-owner'", 'fail({ paths: guarded })'],              // build: the same, of what the merge adds
  ["'contract-migration'", 'fail({ migrations: noDown })'],   // admit, in a run that rolls out: a migration with no down, read from the change's own tree
  ["'held-unchanged'", 'fail({ record: held.seq })'],       // admit, in any run: the commit a telemetry verdict set aside, come back as it was; the verdict is the record named
  ["'conflict'", 'fail({ paths: merged.conflicts })'],        // build: git could not merge it
  ["'ends-runner'", "fail({ by: 'evidence', runs, controls })"],   // lost: no report twice, alone, each time between two controls of its own line that passed
  ["'failed'", 'answer'],                                     // failed: the planted fault `eject-group`; the staging verdict
  ["where === 'production' ? 'production' : 'failed'", 'answer'],   // failed: a staging or production verdict, alone
  ["'held'", 'answer'],                                       // failed: a rollout's verdict on the business metric alone (queue/rollout.mjs), which is a fail read from telemetry
  ['why', 'answer'],                                          // withdrawn
];

test('every place the driver ejects is on the list, with the answer it stands on', () => {
  const source = fs.readFileSync(fileURLToPath(new URL('../queue/driver.mjs', import.meta.url)), 'utf8');
  const found = [];
  for (const line of source.split('\n')) {
    const at = line.indexOf('this.eject(');
    if (at < 0) continue;
    // The call's arguments, split at the commas that are not inside brackets.
    const parts = [''];
    let depth = 0;
    for (const letter of line.slice(at + 'this.eject('.length)) {
      if ('([{'.includes(letter)) depth++;
      if (')]}'.includes(letter)) { if (depth === 0) break; depth--; }
      if (letter === ',' && depth === 0) parts.push(''); else parts[parts.length - 1] += letter;
    }
    found.push([parts[1].trim(), (parts[3] || '(no answer)').trim()]);
  }
  const text = (pairs) => pairs.map((pair) => pair.join('  <-  ')).sort();
  assert.deepEqual(text(found), text(SITES), 'queue/driver.mjs ejects somewhere this list does not know, or no longer does where it says');
  // In withdrawn(), the only place where the reason is not written at the call: a blaming reason is set
  // only together with a fail.
  const withdrawn = source.slice(source.indexOf('  async withdrawn(members) {'), source.indexOf('  // ---- one group'));
  const blaming = [...withdrawn.matchAll(/why = '([a-z-]+)'/g)].map((match) => match[1]).filter((reason) => BLAME[reason]);
  assert.deepEqual(blaming.sort(), ['checks', 'risk']);
  for (const reason of blaming) assert.match(withdrawn, new RegExp(`why = '${reason}'; answer = fail\\(`), reason);
});

test('the risk rule dying is not the risk rule saying no: an unparseable risk.json exits 3, and reads as unknown', async () => {
  const { spawnSync } = await import('node:child_process');
  const os = await import('node:os');
  const path = await import('node:path');
  const root = fileURLToPath(new URL('..', import.meta.url));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'risk-dies-'));
  for (const part of ['gates', 'lib']) fs.cpSync(path.join(root, part), path.join(dir, part), { recursive: true });
  fs.writeFileSync(path.join(dir, 'risk.json'), '{ not json');
  const died = spawnSync(process.execPath, ['gates/risk.mjs', '--fixture', 'nothing.json'], { cwd: dir, encoding: 'utf8' });
  assert.equal(died.status, 3, died.stderr);
  assert.equal(verdictOf(readRisk(died)), VERDICT.unknown);
  // And a fixture that cannot be read, with a risk.json that can: the same.
  fs.cpSync(path.join(root, 'risk.json'), path.join(dir, 'risk.json'));
  const lost = spawnSync(process.execPath, ['gates/risk.mjs', '--fixture', 'nothing.json'], { cwd: dir, encoding: 'utf8' });
  assert.equal(lost.status, 3, lost.stderr);
  assert.equal(verdictOf(readRisk(lost)), VERDICT.unknown);
  fs.rmSync(dir, { recursive: true, force: true });
});
