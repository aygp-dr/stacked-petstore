// attest: does GitHub's own record say that one green staging run, started by the queue,
// vouches for exactly this commit? "A green run exists" is not enough: a run can be on
// another commit, started by someone else, re-run since it was read, or one of two.
//
// The functions take GitHub's JSON and return findings, so they are tested without GitHub
// (test/queue-attest.test.mjs). The driver calls them when staging finishes; the production
// workflow calls them again, from main's copy of this file, before it deploys a group.
//
//   node queue/attest.mjs --sha SHA --run ID --attempt N [--lane NAME]     zero findings or exit 1
//
// A lane (queue/lanes.mjs) has its own group refs, log and branch, and a run that vouches in
// one lane vouches for nothing in another: a lab group is not a group of the main lane.
//
// What this cannot do is in docs/queue-model.md, section 6: every workflow in a repository
// is the same GitHub app, so the record says "a workflow here", never "the queue".
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { WORKFLOWS, CHECKS } from './names.mjs';
import { LANES, laneNamed, groupBranch } from './lanes.mjs';

export const ACTIONS_APP = 15368;                 // GitHub Actions, the app every workflow reports as
export const QUEUE_ACTOR = 'github-actions[bot]'; // who starts a run that the workflow token dispatched
export const GROUP_BRANCH = groupBranch(LANES.main);
export const PIPELINE_PATHS = LANES.main.pipelinePaths;

// run: GET actions/runs/ID. checkRuns: every check run on the commit, all attempts
// (GET commits/SHA/check-runs?filter=all). groupRefs: { branch: sha } of the queue's group refs.
export function attest({ run, checkRuns, sha, attempt, groupRefs, lane = LANES.main }) {
  const findings = [];
  const say = (text) => findings.push(text);
  const id = run?.id ?? '(no run)';
  if (!run) return [`there is no staging run to vouch for ${sha}`];
  if (run.path !== `.github/workflows/${WORKFLOWS.staging}`) say(`run ${id} is a run of ${run.path}, not of the staging workflow`);
  if (run.head_sha !== sha) say(`run ${id} was on ${run.head_sha}, not on ${sha}`);
  if (run.event !== 'workflow_dispatch') say(`run ${id} was started by a ${run.event} event; the queue starts staging by dispatch`);
  if (!groupBranch(lane).test(run.head_branch || '')) say(`run ${id} ran on ${run.head_branch || 'no branch'}, which is not a group ref of the queue${lane.name === 'main' ? '' : `'s ${lane.name} lane`}`);
  else if (groupRefs && groupRefs[run.head_branch] !== sha) say(`${run.head_branch} is at ${groupRefs[run.head_branch] || 'nothing'}, not at ${sha}: the group ref has moved or is gone`);
  if (run.triggering_actor?.login !== QUEUE_ACTOR) say(`run ${id} was started by ${run.triggering_actor?.login || 'nobody'}, not by a workflow`);
  if (run.status !== 'completed' || run.conclusion !== 'success') say(`run ${id} is ${run.status}/${run.conclusion || 'no conclusion'}, not a success`);
  // A re-run keeps the run's id. If the attempt is not the one the queue read, which attempt vouches is ambiguous.
  if (attempt === undefined || attempt === null || attempt === '') say(`no attempt was recorded for run ${id}`);
  else if (Number(run.run_attempt) !== Number(attempt)) say(`run ${id} is at attempt ${run.run_attempt}; the queue read attempt ${attempt}: it was re-run`);

  for (const name of CHECKS.required) {
    const named = (checkRuns || []).filter((check) => check.name === name);
    const foreign = named.filter((check) => check.app?.id !== ACTIONS_APP);
    if (foreign.length) say(`"${name}" on ${sha} is also reported by ${foreign.map((check) => check.app?.slug || `app ${check.app?.id}`).join(', ')}`);
    const fromRun = named.filter((check) => check.app?.id === ACTIONS_APP && check.check_suite?.id === run.check_suite_id);
    if (fromRun.length !== 1) say(`run ${id} reported "${name}" ${fromRun.length} times on ${sha}; exactly one is expected`);
    else if (fromRun[0].conclusion !== 'success') say(`"${name}" from run ${id} is ${fromRun[0].conclusion || fromRun[0].status}`);
    const green = named.filter((check) => check.conclusion === 'success');
    if (green.length > 1) say(`${green.length} green "${name}" check runs on ${sha}; one is expected, so which one vouches is ambiguous`);
  }
  return findings;
}

// The queue's log must end with its intent to deploy this commit, from this run and attempt.
export function attestIntent({ record, sha, run, attempt }) {
  if (!record || record.kind !== 'intent') return [`the queue's log ends with ${record ? `a ${record.kind} record` : 'nothing'}, not with an intent to deploy`];
  const findings = [];
  if (record.group_head !== sha) findings.push(`the queue intends to deploy ${record.group_head}, not ${sha}`);
  if (String(record.staging_run) !== String(run)) findings.push(`the queue's intent names staging run ${record.staging_run}, not ${run}`);
  if (String(record.staging_attempt) !== String(attempt)) findings.push(`the queue's intent names attempt ${record.staging_attempt ?? '(none)'} of that run, not ${attempt}`);
  return findings;
}

// A group is main plus changes that may not touch the pipeline, so its pipeline is main's.
// trees: { path: tree id } at the top level of each commit. In another lane the group is that
// lane's branch plus such changes; `also` is the branch the lane is reset to, because a reset
// commit carries that branch's pipeline, and the lane's own branch may not exist yet.
export function attestPipeline({ group, main, also = null, paths = PIPELINE_PATHS, branch = 'main' }) {
  const same = (path, trees) => Boolean(trees) && Boolean(group[path]) && group[path] === trees[path];
  return paths.filter((path) => !same(path, main) && !same(path, also))
    .map((path) => `${path}/ in the group is not ${branch}'s ${path}/: its staging run did not run ${branch}'s pipeline`);
}

// A status named `queue` on a commit: is it the queue's own? run: GET actions/runs/ID for the
// run its target_url names, or null. Only a run of the drain workflow on main sets it. (Another
// lane's status is its own when the drain ran on a branch that may drive that lane.)
export function ownStatus({ status, run, lane = LANES.main }) {
  return status.creator?.login === QUEUE_ACTOR && Boolean(run)
    && run.path === `.github/workflows/${WORKFLOWS.drain}` && lane.runsFrom.includes(run.head_branch) && ['schedule', 'workflow_dispatch'].includes(run.event);
}

export const runIdOf = (url) => (String(url || '').match(/\/actions\/runs\/(\d+)/) || [])[1] || null;

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = Object.fromEntries(process.argv.slice(2).join(' ').split('--').filter(Boolean).map((pair) => pair.trim().split(/\s+/)));
  const repo = process.env.GITHUB_REPOSITORY;
  if (!args.sha || !args.run || !repo) { console.error('usage: GITHUB_REPOSITORY=owner/name node queue/attest.mjs --sha SHA --run ID --attempt N [--lane NAME]'); process.exit(2); }
  let lane;
  try { lane = laneNamed(args.lane); } catch (error) { console.error(`attest: ${error.message}`); process.exit(2); }
  // missing: what to return when GitHub answers 404 (a ref that does not exist yet); otherwise a failed read ends the run.
  const api = (route, { paginate = false, missing } = {}) => {
    const result = spawnSync('gh', ['api', ...(paginate ? ['--paginate', '--slurp'] : []), `repos/${repo}/${route}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (result.status !== 0 && missing !== undefined && /HTTP 404/.test(result.stderr)) return missing;
    if (result.status !== 0) { console.error(`attest: gh api ${route}: ${result.stderr.trim()}`); process.exit(2); }
    return JSON.parse(result.stdout);
  };
  const topTrees = (commit) => Object.fromEntries(api(`git/trees/${commit}`).tree.filter((entry) => entry.type === 'tree').map((entry) => [entry.path, entry.sha]));
  const run = api(`actions/runs/${args.run}`);
  const checkRuns = api(`commits/${args.sha}/check-runs?filter=all&per_page=100`, { paginate: true }).flatMap((page) => page.check_runs || []);
  const groupRefs = Object.fromEntries(api(`git/matching-refs/${lane.refs.groupPrefix.slice('refs/'.length)}`).map((ref) => [ref.ref.replace('refs/heads/', ''), ref.object.sha]));
  const logTip = api(`git/ref/${lane.refs.log.slice('refs/'.length)}`).object.sha;
  const message = api(`git/commits/${logTip}`).message;
  const record = JSON.parse(message.slice(message.indexOf('\n\n') + 2));
  const headOf = (branch) => api(`git/ref/heads/${branch}`, { missing: null })?.object.sha || null;
  const branch = headOf(lane.branch);
  const source = lane.resetsTo ? headOf(lane.resetsTo) : null;
  if (!branch && !source) { console.error(`attest: the remote has no ${lane.branch}`); process.exit(2); }
  const findings = [
    ...attest({ run, checkRuns, sha: args.sha, attempt: args.attempt, groupRefs, lane }),
    ...attestIntent({ record, sha: args.sha, run: args.run, attempt: args.attempt }),
    ...attestPipeline({ group: topTrees(args.sha), main: branch ? topTrees(branch) : null, also: source ? topTrees(source) : null, paths: lane.pipelinePaths, branch: lane.branch }),
  ];
  for (const finding of findings) console.error(`attest: ${finding}`);
  console.log(findings.length ? `attest: ${args.sha} is NOT vouched for by run ${args.run} (${findings.length} findings)` : `attest: run ${args.run}, attempt ${args.attempt}, vouches for ${args.sha}, and nothing else does`);
  process.exit(findings.length ? 1 : 0);
}
