// A stand-in for GitHub, for the local tests: labels, checks, comments, the staging
// run, the production deploy and the ruleset on main. Git is real (a bare repository
// on disk); everything else is state in this object.
//
// What a tree contains decides how it behaves, so a planted change travels with the
// change, as fault.json does on the real site:
//   fault.json {"fault": NAME}   fails staging at the stage that catches NAME;
//                                wrong-sha passes staging and fails in production
//   plant/flaky-ID               contents N: staging fails at e2e the first N times it sees ID
//   plant/weight-ID              two or more in one tree fail staging at budget (fine alone)
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

export const STAGE_OF = {
  'bad-data': 'lint-src', 'age-plural': 'unit', 'build-crash': 'build', 'leaked-key': 'secrets',
  'broken-link': 'lint-dist', 'field-renamed': 'contract', bloat: 'budget', 'adopt-missing': 'e2e', 'js-error': 'e2e',
};

// The ruleset on main, as an update hook: no deletion, fast-forward only, and the
// required status must be on the commit being pushed. Only `queue` is required: on
// GitHub a check run from a workflow_dispatch run does not count toward a required
// check on a push, so staging's `gate` and `selftest` cannot be required there, and
// the stand-in must not accept what GitHub refuses. FAKE_ADMIN_BYPASS is the owner's
// bypass.
const RULESET_HOOK = `#!/bin/sh
ref=$1 old=$2 new=$3
zero=0000000000000000000000000000000000000000
[ "$ref" = refs/heads/main ] || exit 0
[ -n "$FAKE_ADMIN_BYPASS" ] && exit 0
[ "$new" = "$zero" ] && { echo "GH013: Repository rule violations found: cannot delete main" >&2; exit 1; }
if [ "$old" != "$zero" ] && ! git merge-base --is-ancestor "$old" "$new"; then
  echo "GH013: Repository rule violations found: cannot force-push main" >&2; exit 1
fi
for context in queue; do
  [ -f "$GIT_DIR/fake-status/$new/$context" ] || { echo "GH013: Repository rule violations found: Required status check \\"$context\\" is expected." >&2; exit 1; }
done
exit 0
`;

// A ref of the bare repository, read from its loose file when there is one: the tests ask
// thousands of times, and a process per question is slow on some machines.
export function readRef(repository, name) {
  try {
    const text = fs.readFileSync(path.join(repository, name), 'utf8').trim();
    if (/^[0-9a-f]{40}$/.test(text)) return text;
  } catch { /* packed, or absent: ask git */ }
  const result = spawnSync('git', ['-C', repository, 'rev-parse', '-q', '--verify', `${name}^{commit}`], { encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : null;
}

export class FakeForge {
  constructor(origin) {
    this.origin = origin;
    this.prs = new Map();
    this.clock = 0;
    this.flaky = new Map();
    this.runs = 0;
    this.validated = new Map();      // run id -> { sha, digest }
    this.calls = { validate: [], deploy: [], status: [], risk: [] };
    this.production = { serving: null };
    this.failRollback = false;
    this.dropStatus = '';
    this.hooks = {};                 // onValidate, onDeploy: plant something while the driver waits
    this.unattested = [];            // planted: what GitHub's record of the staging run would contradict
    this.planted = [];               // planted: statuses something other than the queue set
    fs.writeFileSync(path.join(origin, 'hooks', 'update'), RULESET_HOOK, { mode: 0o755 });
  }

  git(args, ok = [0]) {
    const result = spawnSync('git', ['-C', this.origin, ...args], { encoding: 'utf8' });
    if (!ok.includes(result.status)) throw new Error(`fake forge: git ${args.join(' ')}: ${result.stderr}`);
    return { status: result.status, out: result.stdout.trim() };
  }

  // ---- what tests do to the forge

  open({ number, title, ref, labels = ['queue'], checks = { gate: 'success', selftest: 'success' }, draft = false, approvals = 2, tier = 0 }) {
    const head = readRef(this.origin, `refs/heads/${ref}`);
    this.prs.set(number, { number, title, ref, head, labels: [...labels], labeledAt: ++this.clock, checks: { [head]: { ...checks } }, draft, approvals, tier, comments: [], closed: false, opened: head });
    return this.prs.get(number);
  }

  // The author pushed: the head moves, and the new head has no checks or approvals yet.
  pushed(number, checks = {}) {
    const pr = this.prs.get(number);
    pr.head = readRef(this.origin, `refs/heads/${pr.ref}`);
    pr.checks[pr.head] = { ...checks };
    pr.reportedLast = pr.head;
    return pr.head;
  }

  // A check finishes on some commit of the pull request, which need not be its head: a slow run for a
  // commit that has since been pushed over still reports, and it reports last.
  reported(number, sha, checks) {
    const pr = this.prs.get(number);
    pr.checks[sha] = { ...(pr.checks[sha] || {}), ...checks };
    pr.reportedLast = sha;
  }

  relabel(number, checks = { gate: 'success', selftest: 'success' }) {
    const pr = this.prs.get(number);
    pr.checks[pr.head] = { ...checks };
    if (!pr.labels.includes('queue')) pr.labels.push('queue');
    pr.labeledAt = ++this.clock;
  }

  // GitHub marks a pull request merged when its head becomes reachable from the base branch.
  merged() {
    const main = readRef(this.origin, 'refs/heads/main');
    if (this.mergedAt?.main !== main) this.mergedAt = { main, set: new Set(main ? this.git(['rev-list', main]).out.split('\n') : []) };
    return this.mergedAt.set;
  }

  state(number, merged = this.merged()) {
    const pr = this.prs.get(number);
    return merged.has(pr.head) ? 'merged' : pr.closed ? 'closed' : 'open';
  }

  // ---- what the driver asks of a forge

  async queued() {
    const merged = this.merged();
    return [...this.prs.values()].filter((pr) => this.state(pr.number, merged) === 'open' && pr.labels.includes('queue'))
      .map((pr) => ({ number: pr.number, title: pr.title, head: pr.head, fetchRef: `refs/heads/${pr.ref}`, labels: [...pr.labels], labeledAt: pr.labeledAt, draft: pr.draft, base: 'main' }));
  }

  async openHeads() { const merged = this.merged(); return [...this.prs.values()].filter((pr) => this.state(pr.number, merged) === 'open').map((pr) => ({ number: pr.number, head: pr.head })); }

  async pr(number) { const pr = this.prs.get(number); return { number, state: this.state(number), head: pr.head, labels: [...pr.labels] }; }

  async checks(sha) { for (const pr of this.prs.values()) if (pr.checks[sha]) return { ...pr.checks[sha] }; return {}; }
  // What a reader that asks by pull request, not by commit, would see: whatever was reported last.
  // Only the planted fault `exercise-3.32` asks this way.
  async lastReported(number) { const pr = this.prs.get(number); return { ...(pr.checks[pr.reportedLast || pr.head] || {}) }; }

  async risk(number, { raise = 0 } = {}) {
    const pr = this.prs.get(number);
    this.calls.risk.push({ number, raise });
    // The real rule: people required = tier (0, 1, 2), and a raise lifts the tier, capped at high.
    const more = Math.min(2, pr.tier + raise) - pr.approvals;
    return more <= 0 ? { ok: true, text: 'risk: PASS' } : { ok: false, text: `risk: FAIL, ${more} more ${more === 1 ? 'person' : 'people'} must approve commit ${pr.head.slice(0, 7)}` };
  }

  async label(number, { add = [], remove = [] }) {
    const pr = this.prs.get(number);
    pr.labels = [...new Set([...pr.labels.filter((label) => !remove.includes(label)), ...add])];
  }

  async comment(number, body) { this.prs.get(number).comments.push(body); }

  // Something that is not the queue posts a status: it reaches the ruleset like any other.
  plantStatus(sha, context, by = 'another-workflow') {
    this.planted.push({ sha, context, state: 'success', by });
    const dir = path.join(this.origin, 'fake-status', sha);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, context), '');
  }

  async statuses(sha, context) {
    const own = this.calls.status.filter((call) => call.sha === sha && call.context === context).map((call) => ({ state: call.state, by: 'the queue', ours: true }));
    const others = this.planted.filter((status) => status.sha === sha && status.context === context).map((status) => ({ state: status.state, by: status.by, ours: false }));
    return [...own, ...others];
  }

  async setStatus(sha, context, state) {
    this.calls.status.push({ sha, context, state });
    if (this.dropStatus === context) return;   // planted: the status never reaches the ruleset
    const dir = path.join(this.origin, 'fake-status', sha);
    fs.mkdirSync(dir, { recursive: true });
    if (state === 'success') fs.writeFileSync(path.join(dir, context), '');
    else fs.rmSync(path.join(dir, context), { force: true });   // the latest status for a context is the one that counts
  }

  files(sha) { return this.git(['ls-tree', '-r', '--name-only', sha]).out.split('\n').filter(Boolean); }

  show(sha, file) { return this.git(['show', `${sha}:${file}`]).out; }

  fault(sha) { return this.files(sha).includes('fault.json') ? JSON.parse(this.show(sha, 'fault.json')).fault : ''; }

  // The staging run: the gate, on the commit the group ref points at.
  async validate({ ref, sha, prs }) {
    const run = `staging-${++this.runs}`;
    const at = readRef(this.origin, ref);
    if (at !== sha) throw new Error(`fake forge: ${ref} is ${at || 'absent'}, asked to validate ${sha}`);
    await this.hooks.onValidate?.({ sha, prs });
    const files = this.files(sha);
    let stage = STAGE_OF[this.fault(sha)] || '';
    for (const file of files.filter((name) => name.startsWith('plant/flaky-'))) {
      const seen = this.flaky.get(file) || 0;
      this.flaky.set(file, seen + 1);
      if (!stage && seen < Number(this.show(sha, file))) stage = 'e2e';
    }
    if (!stage && files.filter((name) => name.startsWith('plant/weight-')).length > 1) stage = 'budget';
    const tree = this.git(['rev-parse', `${sha}^{tree}`]).out;
    const digest = crypto.createHash('sha256').update(tree).digest('hex');
    this.calls.validate.push({ run, sha, prs: [...prs], ok: !stage, stage });
    if (stage) return { ok: false, stage, run };
    // The staging workflow reports its checks on the commit it ran on.
    await this.setStatus(sha, 'gate', 'success');
    await this.setStatus(sha, 'selftest', 'success');
    this.validated.set(run, { sha, digest, attempt: 1 });
    return { ok: true, run, attempt: 1, digest, sha, tree, unattested: [...this.unattested] };
  }

  // The production deploy. `group` takes only the build a staging run validated.
  async deploy({ sha, mode, run, attempt, digest }) {
    const id = `deploy-${++this.runs}`;
    await this.hooks.onDeploy?.({ sha, mode });
    if (mode === 'group') {
      const built = this.validated.get(run);
      if (!built || built.sha !== sha || built.digest !== digest || built.attempt !== attempt) {
        this.calls.deploy.push({ run: id, sha, mode, ok: false, why: 'not the validated build' });
        return { ok: false, run: id, attempt: 1 };
      }
      const ok = this.fault(sha) !== 'wrong-sha';
      this.production.serving = ok ? sha : `0000000-not-${sha}`;
      this.calls.deploy.push({ run: id, sha, mode, ok });
      return { ok, run: id, attempt: 1 };
    }
    const ok = !this.failRollback;
    this.production.serving = ok ? sha : 'unknown';
    this.calls.deploy.push({ run: id, sha, mode, ok });
    return { ok, run: id, attempt: 1 };
  }

  async productionServing() { return this.production.serving; }

  async continueLater() { this.continued = true; }

  async wait() {}

  actor() { return 'owner'; }
}
