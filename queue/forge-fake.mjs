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
//
// Those are verdicts on a change. The platform failing is planted on the forge instead, with
// plant(): it has nothing to do with what any tree contains, which is the point of it.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { LANES } from './lanes.mjs';
import { CLASS, InfraError } from './failure.mjs';

export const STAGE_OF = {
  'bad-data': 'lint-src', 'age-plural': 'unit', 'build-crash': 'build', 'leaked-key': 'secrets',
  'broken-link': 'lint-dist', 'field-renamed': 'contract', bloat: 'budget', 'adopt-missing': 'e2e', 'js-error': 'e2e',
};

// The ruleset on main, as an update hook: no deletion, fast-forward only, and the
// required status must be on the commit being pushed. Only `queue` is required: on
// GitHub a check run from a workflow_dispatch run does not count toward a required
// check on a push, so staging's `gate` and `selftest` cannot be required there, and
// the stand-in must not accept what GitHub refuses. FAKE_ADMIN_BYPASS is the owner's
// bypass. Every lane's branch has the same three rules, each with its own lane's status.
const RULESET_HOOK = `#!/bin/sh
ref=$1 old=$2 new=$3
zero=0000000000000000000000000000000000000000
case "$ref" in
${Object.values(LANES).map((lane) => `  ${lane.refs.branch}) branch=${lane.branch} required=${lane.status} ;;`).join('\n')}
  *) exit 0 ;;
esac
[ -n "$FAKE_ADMIN_BYPASS" ] && exit 0
[ "$new" = "$zero" ] && { echo "GH013: Repository rule violations found: cannot delete $branch" >&2; exit 1; }
if [ "$old" != "$zero" ] && ! git merge-base --is-ancestor "$old" "$new"; then
  echo "GH013: Repository rule violations found: cannot force-push $branch" >&2; exit 1
fi
for context in $required; do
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
  // lane: the lane the estate is mostly about. A call that names no lane is about this one.
  constructor(origin, lane = LANES.main) {
    this.origin = origin;
    this.lane = lane;
    this.prs = new Map();
    this.clock = 0;
    this.flaky = new Map();
    this.runs = 0;
    this.validated = new Map();      // run id -> { sha, digest, attempt, lane }
    this.calls = { validate: [], deploy: [], status: [], risk: [] };
    this.productions = Object.fromEntries(Object.keys(LANES).map((name) => [name, { serving: null }]));   // one production per lane
    this.failRollback = false;
    this.dropStatus = '';
    this.hooks = {};                 // onValidate, onDeploy: plant something while the driver waits
    this.unattested = [];            // planted: what GitHub's record of the staging run would contradict
    this.planted = [];               // planted: statuses something other than the queue set
    this.infra = [];                 // planted: the platform failing (plant()), each used up as it fires
    this.calls.infra = [];           // every planted platform failure that fired: { op, what }
    fs.writeFileSync(path.join(origin, 'hooks', 'update'), RULESET_HOOK, { mode: 0o755 });
  }

  // The production of the estate's own lane.
  get production() { return this.productions[this.lane.name]; }

  git(args, ok = [0]) {
    const result = spawnSync('git', ['-C', this.origin, ...args], { encoding: 'utf8' });
    if (!ok.includes(result.status)) throw new Error(`fake forge: git ${args.join(' ')}: ${result.stderr}`);
    return { status: result.status, out: result.stdout.trim() };
  }

  // ---- what tests do to the forge

  open({ number, title, ref, labels = ['queue'], checks = { gate: 'success', selftest: 'success' }, draft = false, approvals = 2, tier = 0, base = this.lane.branch }) {
    const head = readRef(this.origin, `refs/heads/${ref}`);
    this.prs.set(number, { number, title, ref, base, head, labels: [...labels], labeledAt: ++this.clock, checks: { [head]: { ...checks } }, draft, approvals, tier, comments: [], commentKeys: [], closed: false, opened: head, replaced: [] });
    return this.prs.get(number);
  }

  // The author pushed: the head moves, and the new head has no checks or approvals yet.
  pushed(number, checks = {}) {
    const pr = this.prs.get(number);
    const was = pr.head;
    pr.head = readRef(this.origin, `refs/heads/${pr.ref}`);
    // GitHub records a head that was force-pushed away, and only that: a head that was pushed over is
    // still inside the new one, and nothing says it was ever the head.
    if (was !== pr.head && this.git(['merge-base', '--is-ancestor', was, pr.head], [0, 1]).status === 1) pr.replaced.push(was);
    pr.checks[pr.head] = { ...checks };
    pr.reportedLast = pr.head;
    // An approval is of a commit (REVIEW.md): nobody has approved the new head.
    if (was !== pr.head) pr.approvals = 0;
    return pr.head;
  }

  // People approve the pull request's present head.
  approved(number, people = 1) { this.prs.get(number).approvals = people; }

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
  merged(base = this.lane.branch) {
    const main = readRef(this.origin, `refs/heads/${base}`);
    this.mergedAt ||= new Map();
    if (this.mergedAt.get(base)?.main !== main) this.mergedAt.set(base, { main, set: new Set(main ? this.git(['rev-list', main]).out.split('\n') : []) });
    return this.mergedAt.get(base).set;
  }

  state(number) {
    const pr = this.prs.get(number);
    return this.merged(pr.base).has(pr.head) ? 'merged' : pr.closed ? 'closed' : 'open';
  }

  // The platform fails: the next `times` calls of `op` (after letting `after` of them through) fail as `what`
  // (queue/failure.mjs). op is a method of this object the driver calls. For most that is a thrown server
  // error. `validate` and `deploy` take the ways a run of a workflow goes wrong:
  //
  //   validate  dispatch-refused   nothing starts                       run-not-started  it starts and no run appears
  //             runner-lost        the run ends with no verdict         run-timeout      the run never reports
  //   deploy    dispatch-refused, run-not-started, run-timeout: as above, and production is not touched
  //             deploy-incomplete  the run ends before verifying; `served: true` if it had already put the
  //                                commit on production when it ended (half applied, one way)
  //             deploy-unconfirmed the run reports success and production still serves what it served
  //                                (half applied, the other way)
  //   productionServing            nobody can say what production serves (the answer is null)
  //   comment   `applied: true`    the comment is posted and the answer to the driver is a server error
  plant(op, { what = 'forge-unavailable', times = 1, after = 0, ...rest } = {}) { this.infra.push({ op, what, times, after, ...rest }); }

  // The planted failure for this call of `op`, if one is due.
  due(op, match = () => true) {
    const fault = this.infra.find((each) => each.op === op && each.times > 0 && match(each));
    if (!fault) return null;
    if (fault.after > 0) { fault.after--; return null; }
    fault.times--;
    this.calls.infra.push({ op, what: fault.what });
    return fault;
  }

  // A plain call to the API: a server error, if one is planted.
  api(op) {
    const fault = this.due(op);
    if (fault) throw new InfraError(fault.what, `planted: ${op} answered HTTP 502`, { where: op });
  }

  // ---- what the driver asks of a forge

  async queued() {
    this.api('queued');
    return [...this.prs.values()].filter((pr) => this.state(pr.number) === 'open' && pr.labels.includes('queue'))
      .map((pr) => ({ number: pr.number, title: pr.title, head: pr.head, fetchRef: `refs/heads/${pr.ref}`, labels: [...pr.labels], labeledAt: pr.labeledAt, draft: pr.draft, base: pr.base, ...(pr.queuedAt ? { queuedAt: pr.queuedAt } : {}) }));
  }

  // Every open pull request, whatever its base: its head, where to fetch it, the branch it is on, the
  // branch it is based on, and the heads it had and force-pushed away.
  async openHeads() {
    this.api('openHeads');
    return [...this.prs.values()].filter((pr) => this.state(pr.number) === 'open')
      .map((pr) => ({ number: pr.number, head: pr.head, fetchRef: `refs/heads/${pr.ref}`, ref: pr.ref, base: pr.base, replaced: [...pr.replaced] }));
  }

  async pr(number) { this.api('pr'); const pr = this.prs.get(number); return { number, state: this.state(number), head: pr.head, labels: [...pr.labels] }; }

  async checks(sha) { this.api('checks'); for (const pr of this.prs.values()) if (pr.checks[sha]) return { ...pr.checks[sha] }; return {}; }
  // What a reader that asks by pull request, not by commit, would see: whatever was reported last.
  // Only the planted fault `exercise-3.32` asks this way.
  async lastReported(number) { const pr = this.prs.get(number); return { ...(pr.checks[pr.reportedLast || pr.head] || {}) }; }

  async risk(number, { raise = 0 } = {}) {
    this.api('risk');
    const pr = this.prs.get(number);
    this.calls.risk.push({ number, raise });
    // The real rule: people required = tier (0, 1, 2), and a raise lifts the tier, capped at high.
    const more = Math.min(2, pr.tier + raise) - pr.approvals;
    return more <= 0 ? { ok: true, text: 'risk: PASS' } : { ok: false, text: `risk: FAIL, ${more} more ${more === 1 ? 'person' : 'people'} must approve commit ${pr.head.slice(0, 7)}` };
  }

  async label(number, { add = [], remove = [] }) {
    this.api('label');
    const pr = this.prs.get(number);
    pr.labels = [...new Set([...pr.labels.filter((label) => !remove.includes(label)), ...add])];
  }

  // `key` says what the comment is, so that whoever posts it can ask afterwards whether it arrived.
  async comment(number, body, key = '') {
    const fault = this.due('comment');
    const pr = this.prs.get(number);
    if (!fault || fault.applied) { pr.comments.push(body); pr.commentKeys.push(key); }
    if (fault) throw new InfraError(fault.what, `planted: the comment on #${number} answered HTTP 502${fault.applied ? ' after it was posted' : ''}`, { where: 'comment' });
  }

  async commented(number, key) { this.api('commented'); return Boolean(key) && this.prs.get(number).commentKeys.includes(key); }

  // Something that is not the queue posts a status: it reaches the ruleset like any other.
  plantStatus(sha, context, by = 'another-workflow') {
    this.planted.push({ sha, context, state: 'success', by });
    const dir = path.join(this.origin, 'fake-status', sha);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, context), '');
  }

  async statuses(sha, context) {
    this.api('statuses');
    const own = this.calls.status.filter((call) => call.sha === sha && call.context === context).map((call) => ({ state: call.state, by: 'the queue', ours: true }));
    const others = this.planted.filter((status) => status.sha === sha && status.context === context).map((status) => ({ state: status.state, by: status.by, ours: false }));
    return [...own, ...others];
  }

  async setStatus(sha, context, state) {
    this.api('setStatus');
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
  async validate({ ref, sha, prs, lane = this.lane }) {
    const lost = this.due('validate');
    // Nothing started, or nothing anybody can find: there is no run to name.
    if (lost && ['dispatch-refused', 'run-not-started', 'forge-unavailable'].includes(lost.what)) {
      this.calls.validate.push({ run: null, sha, prs: [...prs], ok: false, infra: lost.what, ref, lane: lane.name });
      throw new InfraError(lost.what, `planted: ${lost.what} for staging on ${ref}`, { where: 'staging' });
    }
    const run = `staging-${++this.runs}`;
    const at = readRef(this.origin, ref);
    if (at !== sha) throw new Error(`fake forge: ${ref} is ${at || 'absent'}, asked to validate ${sha}`);
    await this.hooks.onValidate?.({ sha, prs });
    // A run that exists and gave no verdict: its runner was lost, or it never reported.
    if (lost) {
      this.calls.validate.push({ run, sha, prs: [...prs], ok: false, infra: lost.what, ref, lane: lane.name });
      return { ok: false, class: CLASS.infra, what: lost.what, run, detail: `planted: staging run ${run} ended with no verdict (${lost.what})` };
    }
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
    this.calls.validate.push({ run, sha, prs: [...prs], ok: !stage, stage, ref, lane: lane.name });
    if (stage) return { ok: false, class: CLASS.change, stage, run };
    // The staging workflow reports its checks on the commit it ran on.
    await this.setStatus(sha, 'gate', 'success');
    await this.setStatus(sha, 'selftest', 'success');
    this.validated.set(run, { sha, digest, attempt: 1, lane: lane.name });
    // GitHub's record names the branch a run was on, and a group ref of another lane is not this lane's.
    const elsewhere = ref.startsWith(lane.refs.groupPrefix) ? [] : [`run ${run} ran on ${ref}, which is not a group ref of the ${lane.name} lane`];
    return { ok: true, run, attempt: 1, digest, sha, tree, unattested: [...this.unattested, ...elsewhere] };
  }

  // The production deploy, to the production of one lane. `group` takes only the build a staging
  // run validated, and only one validated for that lane.
  async deploy({ sha, mode, run, attempt, digest, lane = this.lane }) {
    const production = this.productions[lane.name];
    // A planted failure may be for one mode only (`mode`): a group's deploy, or the rollback after it.
    const lost = this.due('deploy', (fault) => !fault.mode || fault.mode === mode);
    if (lost && ['dispatch-refused', 'run-not-started', 'forge-unavailable'].includes(lost.what)) {
      this.calls.deploy.push({ run: null, sha, mode, ok: false, infra: lost.what, lane: lane.name });
      throw new InfraError(lost.what, `planted: ${lost.what} for the ${mode} deploy of ${sha}`, { where: 'production' });
    }
    const id = `deploy-${++this.runs}`;
    await this.hooks.onDeploy?.({ sha, mode, lane: lane.name });
    if (lost && lost.what === 'deploy-unconfirmed') {
      // The run is green and production was never given the commit.
      this.calls.deploy.push({ run: id, sha, mode, ok: true, infra: lost.what, lane: lane.name });
      return { ok: true, run: id, attempt: 1 };
    }
    if (lost) {
      // The run ended without verifying anything. `served`: it had got as far as putting the commit there.
      if (lost.served) production.serving = sha;
      this.calls.deploy.push({ run: id, sha, mode, ok: false, infra: lost.what, lane: lane.name });
      return { ok: false, class: CLASS.infra, what: lost.what, run: id, attempt: 1, detail: `planted: deploy run ${id} ended before its verification gave a verdict (${lost.what})` };
    }
    if (mode === 'group') {
      const built = this.validated.get(run);
      if (!built || built.sha !== sha || built.digest !== digest || built.attempt !== attempt || built.lane !== lane.name) {
        // The production workflow refuses a build no staging run vouches for. That is the pipeline
        // refusing, before anything is deployed: not a verdict on a change.
        this.calls.deploy.push({ run: id, sha, mode, ok: false, why: 'not the validated build', lane: lane.name });
        return { ok: false, class: CLASS.infra, what: 'deploy-incomplete', run: id, attempt: 1, detail: `deploy run ${id} refused ${sha}: not the validated build` };
      }
      const ok = this.fault(sha) !== 'wrong-sha';
      production.serving = ok ? sha : `0000000-not-${sha}`;
      this.calls.deploy.push({ run: id, sha, mode, ok, lane: lane.name });
      return ok ? { ok, run: id, attempt: 1 } : { ok, class: CLASS.change, stage: 'production', run: id, attempt: 1 };
    }
    const ok = !this.failRollback;
    production.serving = ok ? sha : 'unknown';
    this.calls.deploy.push({ run: id, sha, mode, ok, lane: lane.name });
    return ok ? { ok, run: id, attempt: 1 } : { ok, class: CLASS.change, stage: 'production', run: id, attempt: 1 };
  }

  // null: nobody can say (the one answer that is not a commit).
  async productionServing(lane = this.lane) { return this.due('productionServing') ? null : this.productions[lane.name].serving; }

  async continueLater() { this.continued = true; }

  async wait() {}

  actor() { return 'owner'; }
}
