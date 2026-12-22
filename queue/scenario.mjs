// The scenario: N throwaway changes from the seeded fault plan (80% clean, 20% faulty),
// plus pairs that pass alone and fail together, sent through the queue. It passes only if
// every change ended where the plan predicted and the estate is whole afterwards.
//
//   node queue/scenario.mjs --seed 7 --n 10 --pairs 1 --local     against the fake forge, in a scratch directory
//   node queue/scenario.mjs --seed 7 --n 10 --pairs 1 --dry-run   the plan, the predictions and the commits; pushes nothing
//   node queue/scenario.mjs --seed 7 --n 10 --pairs 1             on GitHub, in the lab lane: resets the lane to main, opens pull
//                                                                 requests on `lab`, labels them, waits, asserts, and resets the
//                                                                 lane again (--no-reset to skip both). Nothing reaches main.
//   node queue/scenario.mjs --seed 7 --n 10 --pairs 1 --lane main  on GitHub, on main and the public site: the same, then reverts
//                                                                 what landed through the queue (--no-revert to skip). Ask for it.
//
// On GitHub the lane is `lab` unless --lane says otherwise; with --local it is `main` unless --lane says otherwise.
//
// The prediction is a rule about the plan, written here without reference to the driver:
//   no fault                      landed
//   wrong-sha                     admitted, fails in production, rolled back, ejected (reason production)
//   any other fault               its own `gate` check is red at the fault's stage; the queue refuses it (reason checks)
//   the first of a pair           landed
//   the second of a pair          fails staging on top of the first, at `budget`; ejected (reason failed)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Lab, workDir } from './lab.mjs';
import { LABEL } from './driver.mjs';
import { laneNamed } from './lanes.mjs';
import { CHECKS, WORKFLOWS } from './names.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PAD = 3000;   // bytes each member of a pair adds to the served script: one fits the budget, two do not

export function plan({ seed, n, pairs = 0 }) {
  const env = { ...process.env };
  delete env.FAULT;
  const out = spawnSync('node', ['fault-plan.mjs', String(seed), String(n)], { cwd: ROOT, env, encoding: 'utf8' });
  if (out.status !== 0) throw new Error(`fault-plan.mjs failed: ${out.stderr}`);
  const changes = JSON.parse(out.stdout).plan.map((c) => ({ id: `c${c.change}`, fault: c.fault === 'none' ? '' : c.fault, stage: c.caughtBy, pair: null }));
  // A pair goes in at fixed places for a given n, a third and two thirds of the way through.
  for (let k = 1; k <= pairs; k++) {
    changes.splice(Math.min(changes.length, Math.floor(n / 3) + 2 * (k - 1)), 0, { id: `p${k}a`, fault: '', stage: null, pair: 'first' });
    changes.splice(Math.min(changes.length, Math.floor((2 * n) / 3) + 2 * k - 1), 0, { id: `p${k}b`, fault: '', stage: null, pair: 'second' });
  }
  return changes.map((change) => ({ ...change, outcome: predict(change), ...(change.pair === 'second' ? { stage: 'budget' } : {}) }));
}

export function predict(change) {
  if (change.pair === 'second') return 'ejected:failed';
  if (!change.fault) return 'landed';
  return change.fault === 'wrong-sha' ? 'ejected:production' : 'ejected:checks';
}

// ---- local: the same plan against the fake forge

export async function localScenario({ work, name, seed, n, pairs = 0, fault = '', env = {}, lane }) {
  const lab = await Lab.make(work, name, { fault, lane });
  const predicted = plan({ seed, n, pairs });
  for (const change of predicted) {
    const files = { [`scenario/${change.id}.md`]: `${change.id}\n` };
    if (change.fault) files['fault.json'] = `${JSON.stringify({ fault: change.fault })}\n`;
    if (change.pair) files[`plant/weight-${change.id}`] = 'x\n';
    // A faulty change other than wrong-sha fails its own gate check, as it does on the real site.
    const checks = { gate: change.fault && change.fault !== 'wrong-sha' ? 'failure' : 'success', selftest: 'success' };
    change.number = lab.pr(`test: scenario ${seed} ${change.id}${change.fault ? ` (${change.fault})` : ''}`, files, { checks });
  }
  const result = await lab.drive({ env });
  const records = lab.records();
  const mismatches = [];
  if (result.state !== 'idle') mismatches.push(`the run ended ${result.state} (${result.reason || ''}), not idle`);
  for (const change of predicted) {
    const ejected = records.find((r) => r.kind === 'ejected' && r.prs[0].number === change.number);
    const got = lab.forge.state(change.number) === 'merged' ? 'landed' : ejected ? `ejected:${ejected.reason}` : 'still queued';
    if (got !== change.outcome) mismatches.push(`${change.id} (#${change.number}${change.fault ? `, ${change.fault}` : ''}): predicted ${change.outcome}, got ${got}`);
    if (change.pair === 'second' && ejected && ejected.stage !== 'budget') mismatches.push(`${change.id}: ejected at ${ejected.stage}, predicted budget`);
  }
  return { lab, predicted, mismatches };
}

// ---- GitHub

// A dropped connection is the network failing, not the queue: the first run on GitHub that got past
// landing died on `git push` with "RPC failed; curl 92 ... CANCEL" and left three pull requests open.
// Only these messages are retried; a refusal (a rule, a 4xx) is an answer and is not.
const TRANSIENT = /RPC failed|unexpected disconnect|remote end hung up|Could not resolve host|Failed to connect to |Couldn't connect to server|Connection (reset|refused|timed out)|Operation timed out|HTTP 50[234]|returned error: 50[0234]|\b50[234] (Bad Gateway|Service Unavailable|Gateway Timeout)|EOF$/m;
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const sh = (command, args, { ok = [0], input, env } = {}) => {
  for (let attempt = 1; ; attempt++) {
    const result = spawnSync(command, args, { cwd: ROOT, encoding: 'utf8', input, env: env || process.env, maxBuffer: 64 * 1024 * 1024 });
    if (ok.includes(result.status)) return result.stdout.trim();
    if (attempt < 4 && TRANSIENT.test(result.stderr || '')) {
      console.log(`scenario: ${command} ${args[0]} failed on the network (attempt ${attempt} of 4); trying again`);
      pause(attempt * 5000);
      continue;
    }
    throw new Error(`${command} ${args.join(' ')}: exit ${result.status}\n${result.stderr}`);
  }
};
const git = (args, options) => sh('git', args, options);
const api = (args, options) => sh('gh', ['api', ...args], options);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// One commit on top of `base` holding the change, built with a throwaway index: the working tree is not touched.
function commitFor(change, { seed, base, coAuthor }) {
  const index = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'scenario-index-')), 'index');
  const env = { ...process.env, GIT_INDEX_FILE: index };
  const add = (file, content) => {
    const blob = git(['hash-object', '-w', '--stdin'], { input: content });
    git(['update-index', '--add', '--cacheinfo', `100644,${blob},${file}`], { env });
  };
  git(['read-tree', base], { env });
  add(`scenario/s${seed}/${change.id}.md`, `Scenario ${seed}, change ${change.id}.\n`);
  if (change.fault) add('fault.json', `${JSON.stringify({ fault: change.fault })}\n`);
  if (change.pair) {
    const script = git(['show', `${base}:site/app.js`]);
    const padding = `/* scenario ${seed} ${change.id}: ${'x'.repeat(PAD - 40)} */\n`;
    add('site/app.js', change.pair === 'first' ? `${padding}${script}\n` : `${script}\n${padding}`);
  }
  const tree = git(['write-tree'], { env });
  fs.rmSync(path.dirname(index), { recursive: true, force: true });
  const title = `test: scenario ${seed} ${change.id}${change.fault ? ` (plants ${change.fault})` : change.pair ? ' (one of a pair that fails together)' : ''}`;
  const message = `${title}\n\nA throwaway change for a queue scenario run. Predicted: ${change.outcome}.\n${coAuthor ? `\nCo-Authored-By: ${coAuthor}\n` : ''}`;
  return { title, commit: git(['commit-tree', tree, '-p', base, '-F', '-'], { input: message }) };
}

// The records of a lane's log, as the remote holds it now.
function logRecords(lane) {
  if (!git(['ls-remote', 'origin', lane.refs.log])) return [];
  git(['fetch', '-q', 'origin', `+${lane.refs.log}:refs/scenario/log`]);
  return git(['log', '--reverse', '--format=%B%x01', 'refs/scenario/log']).split('\x01').map((body) => body.trim()).filter(Boolean).map((body) => JSON.parse(body.slice(body.indexOf('\n\n') + 2)));
}

// What a lane's production serves. The main lane's is the public URL; the lab lane's is GitHub's record of its mock.
async function servedBy(lane, url) {
  if (lane.name !== 'main') return (await import('./forge-github.mjs').then(({ GitHubForge }) => new GitHubForge(process.env, lane).productionServing())) || '(unknown)';
  try { return (await (await fetch(new URL(`version.json?${Date.now()}`, url), { cache: 'no-store' })).json()).sha; } catch { return '(unreadable)'; }
}

// Bring a lane that follows another branch back to that branch's tree: ask the drain for a reset, and wait for
// its record. The same conditions the driver uses decide that there is nothing to do, so the wait cannot be for nothing.
async function resetLane({ repo, lane, reason, minutes = 45 }) {
  const from = lane.resetsTo;
  const at = (ref) => (git(['ls-remote', 'origin', ref]).split('\n').find((line) => line.endsWith(`\t${ref}`)) || '').split('\t')[0] || null;
  const settled = async () => {
    const [branch, source] = [at(lane.refs.branch), at(`refs/heads/${from}`)];
    if (!branch || !source || at(lane.refs.production) !== branch || at(lane.refs.halt)) return false;
    git(['fetch', '-q', 'origin', branch, source]);
    if (git(['rev-parse', `${branch}^{tree}`]) !== git(['rev-parse', `${source}^{tree}`]) || spawnSync('git', ['merge-base', '--is-ancestor', source, branch], { cwd: ROOT }).status !== 0) return false;
    const records = logRecords(lane);
    const baseline = [...records].reverse().find((r) => ['landed', 'clear', 'reset'].includes(r.kind));
    return records.at(-1)?.kind !== 'intent' && baseline?.main === branch && (await servedBy(lane)) === branch;
  };
  if (await settled()) { console.log(`scenario: ${lane.branch} already holds the tree of ${from}; no reset needed`); return; }
  const before = logRecords(lane).length;
  sh('gh', ['workflow', 'run', WORKFLOWS.drain, '--repo', repo, '--ref', 'main', '-f', `lane=${lane.name}`, '-f', 'action=reset', '-f', `reason=${reason}`]);
  console.log(`scenario: asked for a reset of the ${lane.name} lane to ${from} (${reason}); waiting for its record`);
  const deadline = Date.now() + minutes * 60000;
  for (;;) {
    await sleep(30000);
    if (logRecords(lane).some((r) => r.seq > before && r.kind === 'reset') || await settled()) return;
    if (Date.now() > deadline) throw new Error(`the reset of the ${lane.name} lane did not finish in ${minutes} minutes; see the runs of ${WORKFLOWS.drain}`);
  }
}

async function onGitHub({ seed, n, pairs, dryRun, keep, revert, reset, coAuthor, timeoutMinutes, lane }) {
  const repo = process.env.GITHUB_REPOSITORY || sh('gh', ['repo', 'view', '--json', 'nameWithOwner', '-q', '.nameWithOwner']);
  const url = process.env.PRODUCTION_URL || `https://${repo.split('/')[0]}.github.io/${repo.split('/')[1]}/`;
  const REFS = lane.refs;
  const b = lane.branch;
  // A lane that follows another branch starts from that branch's tree, and is created by its first reset.
  if (lane.resetsTo && reset && !dryRun) await resetLane({ repo, lane, reason: `before scenario ${seed}` });
  if (!git(['ls-remote', 'origin', REFS.branch])) {
    if (!dryRun) throw new Error(`the remote has no ${b}: reset the ${lane.name} lane to create it (gh workflow run ${WORKFLOWS.drain} --ref main -f lane=${lane.name} -f action=reset -f reason=...)`);
    console.log(`scenario: the remote has no ${b} yet; the plan below is drawn on ${lane.resetsTo}, which is where a reset would put it`);
  }
  const from = git(['ls-remote', 'origin', REFS.branch]) ? b : lane.resetsTo;
  git(['fetch', '-q', 'origin', `+refs/heads/${from}:refs/remotes/origin/${from}`]);
  const base = git(['rev-parse', `origin/${from}`]);
  if (pairs > 0 && !fs.existsSync(path.join(ROOT, 'budget.json'))) throw new Error('--pairs needs the budget gate (budget.json), which this checkout does not have: run with --pairs 0');
  const changes = plan({ seed, n, pairs });
  console.log(`scenario: seed ${seed}, ${changes.length} changes on ${repo} ${b} ${base.slice(0, 7)}${lane.name === 'main' ? '' : ` (the ${lane.name} lane: nothing reaches main or the public site)`}`);
  for (const change of changes) {
    Object.assign(change, commitFor(change, { seed, base, coAuthor }), { branch: `scenario/s${seed}-${change.id}` });
    console.log(`  ${change.id.padEnd(5)} ${(change.fault || (change.pair ? `pair ${change.pair}` : 'clean')).padEnd(20)} predicted ${change.outcome.padEnd(19)} ${change.commit.slice(0, 7)} -> ${change.branch}`);
  }
  if (dryRun) {
    console.log('scenario: dry run. The commits above exist in this clone only; nothing was pushed and no pull request was opened.');
    console.log('  would run, per change: git push origin <commit>:refs/heads/<branch>; gh pr create; wait for its checks; gh pr edit --add-label queue');
    console.log('  then wait for every pull request to be merged or labelled, and assert the predictions and the estate');
    console.log(lane.resetsTo
      ? `  before and after: reset the ${lane.name} lane to the tree of ${lane.resetsTo} (a logged act of the queue; nothing is reverted through it)`
      : '  then open one more pull request that reverts what landed, label it queue and queue:first, and assert main holds its old tree');
    return 0;
  }

  const failures = [];
  const expect = (label, condition, detail = '') => { if (!condition) { failures.push(`${label}${detail ? `: ${detail}` : ''}`); console.log(`FAIL ${label}${detail ? `: ${detail}` : ''}`); } else console.log(`ok   ${label}`); };
  if (git(['ls-remote', 'origin', REFS.halt])) throw new Error(`the queue is halted; a scenario cannot run. See \`node queue/driver.mjs${lane.name === 'main' ? '' : ` --lane ${lane.name}`} status\`.`);
  const first = (ref) => git(['ls-remote', 'origin', ref]).split('\t')[0];
  const mainLaneBefore = { main: first('refs/heads/main'), production: first('refs/tags/production') };

  // What an earlier run of this seed left behind when it died: close and delete it, so this run starts clean.
  const leftovers = JSON.parse(api([`repos/${repo}/pulls?state=open&per_page=100`])).filter((pr) => pr.head.ref.startsWith(`scenario/s${seed}-`));
  for (const pr of leftovers) {
    api(['-X', 'PATCH', `repos/${repo}/pulls/${pr.number}`, '-f', 'state=closed']);
    console.log(`scenario: closed #${pr.number}, left open by an earlier run`);
  }
  for (const line of git(['ls-remote', 'origin', `refs/heads/scenario/s${seed}-*`]).split('\n').filter(Boolean)) {
    git(['push', '-q', 'origin', `:${line.split('\t')[1]}`], { ok: [0, 1] });
  }

  for (const change of changes) {
    git(['push', '-q', 'origin', `${change.commit}:refs/heads/${change.branch}`]);
    const created = JSON.parse(api(['-X', 'POST', `repos/${repo}/pulls`, '-f', `title=${change.title}`, '-f', `head=${change.branch}`, '-f', `base=${b}`,
      '-f', `body=A throwaway change for queue scenario ${seed}. Predicted outcome: \`${change.outcome}\`. Opened by \`queue/scenario.mjs\`; it is closed and its branch deleted when the run ends.`]));
    change.number = created.number;
    console.log(`scenario: opened #${change.number} for ${change.id}`);
  }

  // The queue will run the risk rule on each change it could admit. Find out now, not as a surprise outcome.
  if (fs.existsSync(path.join(ROOT, 'gates', 'risk.mjs'))) {
    const unapproved = changes.filter((change) => change.outcome !== 'ejected:checks')
      .map((change) => ({ change, risk: spawnSync('node', ['gates/risk.mjs', '--pr', String(change.number), '--repo', repo], { cwd: ROOT, encoding: 'utf8' }) }))
      .filter(({ risk }) => risk.status !== 0);
    if (unapproved.length) {
      for (const { change, risk } of unapproved) console.log(`scenario: #${change.number} ${change.id}: ${risk.stdout.trim().split('\n').at(-1) || risk.stderr.trim()}`);
      console.log('scenario: stopped before labelling. Approve those pull requests and label them by hand, or close them and run again with --co-author "Name <email>"');
      console.log('  (a change an agent co-wrote counts the person directing it as one approver: REVIEW.md).');
      return 2;
    }
  }

  // Wait for each pull request's own checks, then say `queue`, one at a time so the order is the plan's.
  const checksOf = (sha) => JSON.parse(api([`repos/${repo}/commits/${sha}/check-runs?per_page=100`])).check_runs;
  const deadline = Date.now() + timeoutMinutes * 60000;
  for (const change of changes) {
    for (;;) {
      const runs = checksOf(change.commit).filter((run) => CHECKS.required.includes(run.name));
      if (runs.length >= CHECKS.required.length && runs.every((run) => run.status === 'completed')) break;
      if (Date.now() > deadline) throw new Error(`timed out waiting for the checks of #${change.number}`);
      await sleep(20000);
    }
  }
  for (const change of changes) {
    api(['-X', 'POST', `repos/${repo}/issues/${change.number}/labels`, '-f', `labels[]=${LABEL.queue}`]);
    await sleep(2500);
  }
  console.log('scenario: every pull request is labelled `queue`; waiting for the queue');

  const outcomes = [LABEL.landed, LABEL.ejected, LABEL.conflict, LABEL.needsOwner];
  for (;;) {
    let open = 0;
    for (const change of changes) {
      if (change.done) continue;
      const pr = JSON.parse(api([`repos/${repo}/pulls/${change.number}`]));
      const labels = pr.labels.map((label) => label.name);
      // `queue:landed` can show a moment before GitHub marks the pull request merged: wait for both.
      if (pr.merged || labels.some((label) => outcomes.includes(label) && label !== LABEL.landed)) { change.done = { merged: pr.merged, labels, head: pr.head.sha }; console.log(`scenario: #${change.number} ${change.id}: ${pr.merged ? 'merged' : labels.filter((l) => outcomes.includes(l)).join(',')}`); } else open++;
    }
    if (!open) break;
    if (git(['ls-remote', 'origin', REFS.halt])) { failures.push('the queue halted during the run'); break; }
    if (Date.now() > deadline) { failures.push(`timed out with ${open} pull request(s) still in the queue`); break; }
    await sleep(30000);
  }

  // Every change ended where the plan predicted.
  git(['fetch', '-q', 'origin', `+refs/heads/${b}:refs/remotes/origin/${b}`, `+${REFS.production}:refs/scenario/production`]);
  const records = logRecords(lane);
  for (const change of changes) {
    const comments = JSON.parse(api([`repos/${repo}/issues/${change.number}/comments?per_page=100`])).map((comment) => comment.body).join('\n');
    const ejected = records.find((r) => r.kind === 'ejected' && r.prs[0].number === change.number);
    const got = change.done?.merged ? 'landed' : ejected ? `ejected:${ejected.reason}` : 'not finished';
    expect(`#${change.number} ${change.id}${change.fault ? ` (${change.fault})` : ''}: ${change.outcome}`, got === change.outcome, `got ${got}`);
    expect(`#${change.number}: its branch is the commit that was pushed`, git(['ls-remote', 'origin', `refs/heads/${change.branch}`]).startsWith(change.commit));
    const onMain = spawnSync('git', ['merge-base', '--is-ancestor', change.commit, `origin/${b}`], { cwd: ROOT }).status === 0;
    if (change.outcome === 'landed') {
      expect(`#${change.number}: labelled ${LABEL.landed}, on ${b}, and in a landing record`, Boolean(change.done?.labels.includes(LABEL.landed)) && onMain
        && records.some((r) => r.kind === 'landed' && r.prs.some((p) => p.number === change.number && p.head === change.commit)));
    } else {
      expect(`#${change.number}: nothing of it is on ${b}`, !onMain);
    }
    if (change.outcome === 'ejected:production') expect(`#${change.number}: told it failed in production`, comments.includes('failed in production'));
    if (change.outcome === 'ejected:failed') expect(`#${change.number}: told the stage, ${change.stage}`, comments.includes(`failed at \`${change.stage}\``), ejected?.stage);
    if (change.outcome === 'ejected:checks') {
      const gate = checksOf(change.commit).find((run) => run.name === CHECKS.gate);
      const log = gate ? sh('gh', ['api', `repos/${repo}/actions/jobs/${gate.id}/logs`], { ok: [0, 1] }) : '';
      expect(`#${change.number}: its own gate failed at ${change.stage}`, gate?.conclusion === 'failure' && log.includes(`gate: FAIL at ${change.stage}`), gate?.conclusion);
    }
  }

  // The estate is whole.
  const main = git(['rev-parse', `origin/${b}`]);
  const production = git(['rev-parse', 'refs/scenario/production']);
  expect(`${b} and the production tag hold the same tree`, git(['rev-parse', `${main}^{tree}`]) === git(['rev-parse', `${production}^{tree}`]), `${b} ${main}, production ${production}`);
  const baseline = [...records].reverse().find((r) => ['landed', 'clear', 'reset'].includes(r.kind));
  expect(`${b} is where the queue last left it`, baseline?.main === main, `${b} ${main}, last record ${baseline?.main}`);
  let serving = '';
  for (let tries = 0; tries < 18 && serving !== production; tries++) {
    serving = await servedBy(lane, url);
    if (serving !== production) await sleep(10000);
  }
  expect(`${lane.name === 'main' ? url : `the ${lane.name} lane's mock production`} serves the production tag`, serving === production, `serves ${serving}, tag ${production}`);
  if (lane.name !== 'main') {
    // The point of the lane: the main lane is where it was when this run began.
    expect('main did not move', git(['ls-remote', 'origin', 'refs/heads/main']).startsWith(mainLaneBefore.main), `was ${mainLaneBefore.main}`);
    expect('the production tag did not move', git(['ls-remote', 'origin', 'refs/tags/production']).startsWith(mainLaneBefore.production), `was ${mainLaneBefore.production}`);
  }
  expect('the queue is not halted', !git(['ls-remote', 'origin', REFS.halt]));
  expect('the log is numbered 1..n', records.every((r, i) => r.seq === i + 1));

  // Put main back the way it was: one pull request that reverts everything the scenario landed,
  // through the same queue, first in line. Without it a second run would start from a heavier site.
  if (!lane.resetsTo && revert && main !== base && !failures.length) {
    const title = `revert: scenario ${seed}, everything it landed`;
    const commit = git(['commit-tree', `${base}^{tree}`, '-p', main, '-F', '-'], { input: `${title}\n\nRestores the tree of ${base}.\n${coAuthor ? `\nCo-Authored-By: ${coAuthor}\n` : ''}` });
    const branch = `scenario/s${seed}-revert`;
    git(['push', '-q', 'origin', `${commit}:refs/heads/${branch}`]);
    const number = JSON.parse(api(['-X', 'POST', `repos/${repo}/pulls`, '-f', `title=${title}`, '-f', `head=${branch}`, '-f', 'base=main',
      '-f', `body=Restores \`main\` to the tree it had before queue scenario ${seed} (\`${base}\`). Opened by \`queue/scenario.mjs\`; labelled \`queue:first\` because a revert goes first in line.`])).number;
    console.log(`scenario: opened #${number} to revert what landed`);
    const until = Date.now() + 60 * 60000;
    for (;;) {
      const runs = checksOf(commit).filter((run) => CHECKS.required.includes(run.name));
      if ((runs.length >= CHECKS.required.length && runs.every((run) => run.status === 'completed')) || Date.now() > until) break;
      await sleep(20000);
    }
    api(['-X', 'POST', `repos/${repo}/issues/${number}/labels`, '-f', `labels[]=${LABEL.queue}`, '-f', `labels[]=${LABEL.first}`]);
    let merged = false;
    for (;;) {
      const pr = JSON.parse(api([`repos/${repo}/pulls/${number}`]));
      merged = pr.merged;
      if (merged || pr.labels.some((label) => outcomes.includes(label.name)) || Date.now() > until) break;
      await sleep(30000);
    }
    git(['fetch', '-q', 'origin', '+refs/heads/main:refs/remotes/origin/main', `+${REFS.production}:refs/scenario/production`]);
    expect(`#${number}: the revert landed through the queue`, merged);
    expect('main holds the tree it had before the scenario', git(['rev-parse', 'origin/main^{tree}']) === git(['rev-parse', `${base}^{tree}`]));
    expect('and so does the production tag', git(['rev-parse', 'refs/scenario/production^{tree}']) === git(['rev-parse', `${base}^{tree}`]));
    if (merged && !keep) git(['push', '-q', 'origin', `:refs/heads/${branch}`], { ok: [0, 1] });
  }

  // A lane that follows another branch is not reverted through its queue: it is reset. Not after a failure: what is there is the evidence.
  if (lane.resetsTo && reset && !keep && !failures.length) {
    try {
      await resetLane({ repo, lane, reason: `after scenario ${seed}` });
      git(['fetch', '-q', 'origin', `+refs/heads/${b}:refs/remotes/origin/${b}`, `+refs/heads/${lane.resetsTo}:refs/remotes/origin/${lane.resetsTo}`]);
      expect(`${b} holds the tree of ${lane.resetsTo} again`, git(['rev-parse', `origin/${b}^{tree}`]) === git(['rev-parse', `origin/${lane.resetsTo}^{tree}`]));
    } catch (error) { expect(`the ${lane.name} lane was reset after the run`, false, error.message); }
  }

  if (!keep) {
    for (const change of changes) {
      if (!change.done?.merged) api(['-X', 'PATCH', `repos/${repo}/pulls/${change.number}`, '-f', 'state=closed']);
      git(['push', '-q', 'origin', `:refs/heads/${change.branch}`], { ok: [0, 1] });
    }
  }
  console.log(failures.length ? `scenario: ${failures.length} thing(s) did not end as planned` : `scenario: all ${changes.length} changes ended as planned, and the estate is whole`);
  return failures.length ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
  const settings = { seed: Number(option('--seed', 7)), n: Number(option('--n', 10)), pairs: Number(option('--pairs', 1)) };
  if (![settings.seed, settings.n, settings.pairs].every(Number.isInteger) || settings.n < 1) { console.error('usage: node queue/scenario.mjs --seed S --n N [--pairs P] [--lane main|lab] [--local | --dry-run] [--keep] [--no-revert] [--no-reset] [--co-author "Name <email>"] [--timeout MINUTES]'); process.exit(2); }
  if (args.includes('--local')) {
    const outcome = await localScenario({ work: workDir(), name: `scenario-${settings.seed}`, ...settings, lane: laneNamed(option('--lane', process.env.QUEUE_LANE || 'main')) });
    for (const change of outcome.predicted) console.log(`  #${String(change.number).padEnd(3)} ${change.id.padEnd(5)} ${(change.fault || (change.pair ? `pair ${change.pair}` : 'clean')).padEnd(20)} ${change.outcome}`);
    for (const line of outcome.mismatches) console.log(`FAIL ${line}`);
    console.log(outcome.mismatches.length ? 'scenario (local): not as planned' : `scenario (local): all ${outcome.predicted.length} changes ended as planned`);
    process.exit(outcome.mismatches.length ? 1 : 0);
  }
  // On GitHub the lab lane is the default: a scenario on main moves main and the public site, and has to be asked for.
  process.exit(await onGitHub({ ...settings, lane: laneNamed(option('--lane', 'lab')), dryRun: args.includes('--dry-run'), keep: args.includes('--keep'), revert: !args.includes('--no-revert'), reset: !args.includes('--no-reset'), coAuthor: option('--co-author', process.env.SCENARIO_CO_AUTHOR || ''), timeoutMinutes: Number(option('--timeout', 180)) }));
}
