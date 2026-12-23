// attest: does GitHub's own record say that one green staging run, started by the queue,
// vouches for exactly this commit? "A green run exists" is not enough: a run can be on
// another commit, started by someone else, re-run since it was read, or one of two.
//
// The functions take GitHub's JSON and return findings, so they are tested without GitHub
// (test/queue-attest.test.mjs). The driver calls them when staging finishes; the production
// workflow calls them again, from main's copy of this file, before it deploys a group.
//
//   node queue/attest.mjs --sha SHA --run ID --attempt N     zero findings or exit 1
//
// What this cannot do is in docs/queue-model.md, section 6: every workflow in a repository
// is the same GitHub app, so the record says "a workflow here", never "the queue".
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { WORKFLOWS, CHECKS } from './names.mjs';

export const ACTIONS_APP = 15368;                 // GitHub Actions, the app every workflow reports as
export const QUEUE_ACTOR = 'github-actions[bot]'; // who starts a run that the workflow token dispatched
export const GROUP_BRANCH = /^queue\/group-[0-9a-f]+$/;
export const PIPELINE_PATHS = ['.github', 'queue'];

// run: GET actions/runs/ID. checkRuns: every check run on the commit, all attempts
// (GET commits/SHA/check-runs?filter=all). groupRefs: { branch: sha } of the queue's group refs.
export function attest({ run, checkRuns, sha, attempt, groupRefs }) {
  const findings = [];
  const say = (text) => findings.push(text);
  const id = run?.id ?? '(no run)';
  if (!run) return [`there is no staging run to vouch for ${sha}`];
  if (run.path !== `.github/workflows/${WORKFLOWS.staging}`) say(`run ${id} is a run of ${run.path}, not of the staging workflow`);
  if (run.head_sha !== sha) say(`run ${id} was on ${run.head_sha}, not on ${sha}`);
  if (run.event !== 'workflow_dispatch') say(`run ${id} was started by a ${run.event} event; the queue starts staging by dispatch`);
  if (!GROUP_BRANCH.test(run.head_branch || '')) say(`run ${id} ran on ${run.head_branch || 'no branch'}, which is not a group ref of the queue`);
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
// trees: { path: tree id } at the top level of each commit.
export function attestPipeline({ group, main }) {
  return PIPELINE_PATHS.filter((path) => !group[path] || group[path] !== main[path])
    .map((path) => `${path}/ in the group is not main's ${path}/: its staging run did not run main's pipeline`);
}

// A status named `queue` on a commit: is it the queue's own? run: GET actions/runs/ID for the
// run its target_url names, or null. Only a run of the drain workflow on main sets it.
export function ownStatus({ status, run }) {
  return status.creator?.login === QUEUE_ACTOR && Boolean(run)
    && run.path === `.github/workflows/${WORKFLOWS.drain}` && run.head_branch === 'main' && ['schedule', 'workflow_dispatch'].includes(run.event);
}

export const runIdOf = (url) => (String(url || '').match(/\/actions\/runs\/(\d+)/) || [])[1] || null;

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = Object.fromEntries(process.argv.slice(2).join(' ').split('--').filter(Boolean).map((pair) => pair.trim().split(/\s+/)));
  const repo = process.env.GITHUB_REPOSITORY;
  if (!args.sha || !args.run || !repo) { console.error('usage: GITHUB_REPOSITORY=owner/name node queue/attest.mjs --sha SHA --run ID --attempt N'); process.exit(2); }
  const api = (route, paginate = false) => {
    const result = spawnSync('gh', ['api', ...(paginate ? ['--paginate', '--slurp'] : []), `repos/${repo}/${route}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (result.status !== 0) { console.error(`attest: gh api ${route}: ${result.stderr.trim()}`); process.exit(2); }
    return JSON.parse(result.stdout);
  };
  const topTrees = (commit) => Object.fromEntries(api(`git/trees/${commit}`).tree.filter((entry) => entry.type === 'tree').map((entry) => [entry.path, entry.sha]));
  const run = api(`actions/runs/${args.run}`);
  const checkRuns = api(`commits/${args.sha}/check-runs?filter=all&per_page=100`, true).flatMap((page) => page.check_runs || []);
  const groupRefs = Object.fromEntries(api('git/matching-refs/heads/queue/group-').map((ref) => [ref.ref.replace('refs/heads/', ''), ref.object.sha]));
  const logTip = api('git/ref/queue/log').object.sha;
  const message = api(`git/commits/${logTip}`).message;
  const record = JSON.parse(message.slice(message.indexOf('\n\n') + 2));
  const main = api('git/ref/heads/main').object.sha;
  const findings = [
    ...attest({ run, checkRuns, sha: args.sha, attempt: args.attempt, groupRefs }),
    ...attestIntent({ record, sha: args.sha, run: args.run, attempt: args.attempt }),
    ...attestPipeline({ group: topTrees(args.sha), main: topTrees(main) }),
  ];
  for (const finding of findings) console.error(`attest: ${finding}`);
  console.log(findings.length ? `attest: ${args.sha} is NOT vouched for by run ${args.run} (${findings.length} findings)` : `attest: run ${args.run}, attempt ${args.attempt}, vouches for ${args.sha}, and nothing else does`);
  process.exit(findings.length ? 1 : 0);
}
