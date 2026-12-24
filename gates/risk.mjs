// node gates/risk.mjs --pr N [--label]     the tier of a pull request, and whether enough people have approved its head commit
// node gates/risk.mjs --fixture FILE       the same, from a recorded pull request (for tests and examples)
// --raise N adds N steps to the floor for this run without editing risk.json: how a caller applies a tripped circuit breaker.
// Exit 0 when enough people approved, 1 when not. RISK_ENFORCE=0 reports and exits 0 (observe only).
// Runs from whatever checkout calls it. The run that BINDS is the queue's, from main; a run on the pull request's own copy is advice.
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { decide, TIERS } from '../lib/risk.mjs';

// Exit: 0 enough people have approved; 1 not enough (with the line `risk: FAIL`); 2 the forge could not be asked,
// or the arguments are wrong; 3 the rule itself died. Node's own exit for an uncaught exception is 1, which would
// read as "not enough people": so nothing here is left to exit that way.
for (const event of ['uncaughtException', 'unhandledRejection']) {
  process.on(event, (error) => { console.error(`risk: could not be computed: ${error?.stack || error}`); process.exit(3); });
}
const args = process.argv.slice(2);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
const config = JSON.parse(fs.readFileSync('risk.json', 'utf8'));
if (option('--raise') !== null) {
  const extra = Number(option('--raise'));
  if (!Number.isInteger(extra) || extra < 0) { console.error('--raise takes a whole number, 0 or more: it can only raise'); process.exit(2); }
  config.raise += extra;
}
const gh = (...call) => {
  const out = spawnSync('gh', call, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (out.status !== 0) { console.error(out.stderr.trim()); process.exit(2); }
  return out.stdout;
};
const pages = (path) => gh('api', '--paginate', '--slurp', path).trim() ? JSON.parse(gh('api', '--paginate', '--slurp', path)).flat() : [];

let input;
if (option('--fixture')) {
  input = JSON.parse(fs.readFileSync(option('--fixture'), 'utf8'));
} else {
  const number = option('--pr');
  if (!number) { console.error('usage: node gates/risk.mjs (--pr N [--label] | --fixture FILE) [--raise N]'); process.exit(2); }
  const repo = option('--repo') || process.env.GITHUB_REPOSITORY || JSON.parse(gh('repo', 'view', '--json', 'nameWithOwner')).nameWithOwner;
  const pr = JSON.parse(gh('api', `repos/${repo}/pulls/${number}`));
  input = {
    number: pr.number, head: pr.head.sha, author: pr.user.login, authorIsBot: pr.user.type === 'Bot',
    labels: pr.labels.map((label) => label.name),
    files: pages(`repos/${repo}/pulls/${number}/files?per_page=100`).map((f) => ({ path: f.filename, status: f.status, additions: f.additions, deletions: f.deletions })),
    commits: pages(`repos/${repo}/pulls/${number}/commits?per_page=100`).map((c) => ({ message: c.commit.message })),
    reviews: pages(`repos/${repo}/pulls/${number}/reviews?per_page=100`).map((r) => ({ user: r.user.login, bot: r.user.type === 'Bot', state: r.state, commit_id: r.commit_id, submitted_at: r.submitted_at })),
  };
  if (pr.changed_files > input.files.length) input.files.push({ path: '.github/incomplete-file-list', status: 'modified', additions: 0, deletions: 0 });  // incomplete means high
  if (args.includes('--label')) {
    const result = decide(input, config);
    for (const tier of TIERS) gh('label', 'create', `risk:${tier}`, '--repo', repo, '--force', '--color', { low: '0e8a16', medium: 'fbca04', high: 'b60205' }[tier], '--description', `${TIERS.indexOf(tier)} more ${TIERS.indexOf(tier) === 1 ? 'person' : 'people'} must approve`);
    const stale = input.labels.filter((label) => label.startsWith('risk:') && label !== result.label);
    gh('pr', 'edit', String(number), '--repo', repo, '--add-label', result.label, ...(stale.length ? ['--remove-label', stale.join(',')] : []));
  }
}

const result = decide(input, config);
const lines = [
  `risk: ${result.tier}${result.floor !== result.tier ? ` (floor ${result.floor})` : ''}: ${result.reasons.join('; ')}`,
  `people required: ${result.required}; have ${result.have}` +
    `${result.director ? ` (${result.director} directs an agent-written change and counts as one)` : ''}` +
    `${result.approvers.length ? `; approved this commit: ${result.approvers.join(', ')}` : ''}`,
  result.pass ? 'risk: PASS' : `risk: FAIL, ${result.required - result.have} more ${result.required - result.have === 1 ? 'person' : 'people'} must approve commit ${String(input.head).slice(0, 7)}`,
];
console.log(lines.join('\n'));
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.map((line) => `- ${line}`).join('\n') + '\n');
process.exit(result.pass || process.env.RISK_ENFORCE === '0' ? 0 : 1);
