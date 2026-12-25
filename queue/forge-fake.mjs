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
//   plant/dies-ID                the staging run of any tree that holds one ends with no verdict: the
//                                change ends its runner, and no gate ever says so
//   plant/dies-with-ID           two or more in one tree end the staging run with no verdict (fine alone)
//
// Those are about a change. The platform failing is planted on the forge instead, with plant(): it has
// nothing to do with what any tree contains, which is the point of it.
//
// Each lane's production is a queue/production-fake.mjs: one slot when it is deployed to as it always
// was, two when a rollout is judged on telemetry (queue/rollout.mjs). What a build does to the telemetry
// also travels in its tree (plant/errors-ID, plant/adoptions-ID, plant/migration-ID); what the provider
// and the router do wrong is rigged on the production, or planted with plant() like any other failure.
//
// TWO WAYS IN, ONE WORLD. The driver can be handed this object as its forge (the methods under "what the
// driver asks of a forge"), or the real adapter, queue/forge-github.mjs, with queue/github-stub.mjs under
// it answering its `gh` calls from this same object (the methods named raw...). Everything that happens,
// and every planted failure, is decided in the raw methods, in GitHub's terms: an HTTP status, a run's
// conclusion, its jobs and steps, an artifact that is or is not there. What that MEANS is decided by the
// same functions for both (queue/failure.mjs). T50 in queue/test.mjs runs one script through both ways in
// and fails on any difference in what the driver ends up having done.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { LANES } from './lanes.mjs';
import { CLASS, InfraError, classifyStaging, classifyDeploy, checkWord, readRisk, answered } from './failure.mjs';
import { Production } from './production-fake.mjs';
import { WORKFLOWS, VERDICTS } from './names.mjs';

// What GitHub answered when it did not answer the question: a status and its words.
// status 0: nothing answered at all, and the words carry no status (as `gh` prints for a host it cannot reach).
export class Http extends Error {
  constructor(status, words) { super(status ? `HTTP ${status}: ${words}` : words); this.status = status; this.words = words; }
  // What `gh api` prints for it on stderr.
  said() { return this.status ? `gh: ${this.words} (HTTP ${this.status})` : `error connecting to api.github.com: ${this.words}`; }
}
const WORDS = { 0: 'dial tcp: lookup api.github.com: no such host', 403: 'API rate limit exceeded for installation', 404: 'Not Found', 422: 'Unprocessable Entity', 502: 'Bad Gateway', 503: 'Service Unavailable' };
const http = (fault, fallback = 502) => new Http(fault.status ?? fallback, fault.words || WORDS[fault.status ?? fallback] || 'error');
const ACTIONS = { id: 15368, slug: 'github-actions' };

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
    this.calls = { validate: [], deploy: [], status: [], risk: [], rollout: [] };
    this.traitsOf = new Map();
    this.productions = Object.fromEntries(Object.keys(LANES).map((name) => [name, new Production({ traits: (sha) => this.traits(sha) })]));   // one production per lane
    this.failRollback = false;
    this.dropStatus = '';
    this.hooks = {};                 // onValidate, onDeploy, onPromote, onBake: plant something while the driver waits
    this.unattested = [];            // planted: what GitHub's record of the staging run would contradict
    this.planted = [];               // planted: statuses something other than the queue set
    this.infra = [];                 // planted: the platform failing (plant()), each used up as it fires
    this.calls.infra = [];           // every planted platform failure that fired: { op, what }
    this.records = new Map();        // run id -> { record, jobs, artifacts, hidden }: every workflow run there has been
    this.stamps = Object.fromEntries(Object.keys(LANES).map((name) => [name, { run: 'deploy-0', attempt: 1 }]));   // which run put there what each production serves
    this.lastDeploy = null;          // { mode, lane, sha } of the last production run that got as far as deploying
    this.late = [];                  // production runs that were started and have not appeared yet (appear())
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

  open({ number, title, ref, labels = ['queue'], checks = { gate: 'success', selftest: 'success' }, draft = false, approvals = 2, tier = 0, base = this.lane.branch, author = 'author' }) {
    const head = readRef(this.origin, `refs/heads/${ref}`);
    this.git(['update-ref', `refs/pull/${number}/head`, head]);   // GitHub keeps every pull request's head under this name
    this.prs.set(number, { number, title, ref, base, head, author, labels: [...labels], labeledAt: ++this.clock, checks: { [head]: { ...checks } }, draft, approvals, tier, comments: [], commentKeys: [], closed: false, opened: head, replaced: [] });
    return this.prs.get(number);
  }

  // The author pushed: the head moves, and the new head has no checks or approvals yet.
  pushed(number, checks = {}) {
    const pr = this.prs.get(number);
    const was = pr.head;
    pr.head = readRef(this.origin, `refs/heads/${pr.ref}`);
    this.git(['update-ref', `refs/pull/${number}/head`, pr.head]);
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
  // (queue/failure.mjs). `when` (a function of this object) makes it fail for as long as that holds instead,
  // however often it is asked: an adapter that asks six times and one that asks once must see the same thing.
  //
  //   queued, openHeads, pr, checks, statuses, setStatus, label, commented, risk
  //                               the API answers that call with HTTP 502 (risk: gates/risk.mjs exits 2), or with
  //                               `status` and `words`: status 0 is no answer at all, with words that carry no
  //                               status; 403 is a rate limit. Neither is an answer to the question asked
  //   comment  `applied: true`    the comment is posted and the answer is HTTP 502
  //   validate dispatch-refused   the workflow cannot be started      run-not-started  it starts; no run appears
  //            runner-lost        the run ends with no verdict         run-timeout      the run never finishes
  //            report-unreadable  the gate ran and the report it uploaded is an empty file
  //            `when` is also told what the run is of: (forge, { control, prs })
  //   deploy   dispatch-refused, run-not-started, run-timeout: as above, and production is not touched
  //            deploy-incomplete  the run ends before verifying; `served: true` if the commit was on
  //                               production by then, else it stopped in the build job
  //            not-served         the deploy step is green, production still serves the earlier deploy, and
  //                               the step that asks what production serves fails
  //            unreadable         the commit is deployed, and that step is never answered
  //            deploy-unconfirmed the whole run is green and production still serves the earlier deploy
  //            `mode`: only a group's deploy, or only a rollback
  //            run-not-started with `later: true`: the run is not lost, it is late. appear() lets it happen
  //   productionServing           what production serves cannot be read
  //   candidate, markers, probe, weight, telemetry, promote, slots, abandon
  //                               a rollout's own calls (below): each is answered with HTTP 502, telemetry with 503.
  //                               `applied: true` on one that changes something (candidate, weight, promote,
  //                               abandon): the change is made and the answer is the failure
  plant(op, { what = 'forge-unavailable', times, after = 0, when = null, ...rest } = {}) {
    this.infra.push({ op, what, times: times ?? (when ? Infinity : 1), after, when, ...rest });
  }

  // The planted failure for this call of `op`, if one is due.
  due(op, match = () => true, about = {}) {
    const fault = this.infra.find((each) => each.op === op && each.times > 0 && match(each) && (!each.when || each.when(this, about)));
    if (!fault) return null;
    if (fault.after > 0) { fault.after--; return null; }
    fault.times--;
    this.calls.infra.push({ op, what: fault.what });
    return fault;
  }

  // A plain call to the API, in GitHub's terms: HTTP 502, if one is planted.
  rawApi(op) { const fault = this.due(op); if (fault) throw http(fault); }

  // The same call, as the driver's forge: a server error is the platform's failure.
  api(op) {
    try { this.rawApi(op); } catch (error) { throw this.platform(error, op); }
  }

  // By the same rule the real adapter applies to what `gh` printed: only an explicit 4xx that is no rate limit is an answer.
  platform(error, where) { return error instanceof Http && !answered(error.said()) ? new InfraError('forge-unavailable', `${where}: ${error.said()}`, { where }) : error; }

  // ---- what the driver asks of a forge

  async queued() {
    this.api('queued');
    return [...this.prs.values()].filter((pr) => this.state(pr.number) === 'open' && pr.labels.includes('queue'))
      .map((pr) => ({ number: pr.number, title: pr.title, head: pr.head, author: pr.author, fetchRef: `refs/heads/${pr.ref}`, labels: [...pr.labels], labeledAt: pr.labeledAt, draft: pr.draft, base: pr.base, ...(pr.queuedAt ? { queuedAt: pr.queuedAt } : {}) }));
  }

  // Every open pull request, whatever its base: its head, where to fetch it, the branch it is on, the
  // branch it is based on, and the heads it had and force-pushed away.
  async openHeads() {
    this.api('openHeads');
    return [...this.prs.values()].filter((pr) => this.state(pr.number) === 'open')
      .map((pr) => ({ number: pr.number, head: pr.head, fetchRef: `refs/heads/${pr.ref}`, ref: pr.ref, base: pr.base, replaced: [...pr.replaced] }));
  }

  async pr(number) { this.api('pr'); const pr = this.prs.get(number); return { number, state: this.state(number), head: pr.head, labels: [...pr.labels] }; }

  // The check runs on a commit, as GitHub lists them. A test writes a check as one word: success, failure
  // or pending, or any conclusion GitHub has (cancelled, timed_out, stale, ...), which is then a completed run.
  rawCheckRuns(sha) {
    this.rawApi('checks');
    for (const pr of this.prs.values()) {
      if (pr.checks[sha]) return Object.entries(pr.checks[sha]).map(([name, word], id) => ({ id, name, ...(word === 'pending' ? { status: 'in_progress', conclusion: null } : { status: 'completed', conclusion: word }), app: ACTIONS }));
    }
    // A group commit carries the checks its staging run reported, under the names a pull request reports them.
    return [...this.records.values()].filter((run) => run.staging && run.record.head_sha === sha && run.record.status === 'completed' && !run.hidden)
      .flatMap((run) => run.jobs.map((job, id) => ({ id, name: job.name, status: 'completed', conclusion: job.conclusion, app: ACTIONS, check_suite: { id: run.record.check_suite_id } })));
  }

  async checks(sha) {
    let runs;
    try { runs = this.rawCheckRuns(sha); } catch (error) { throw this.platform(error, 'checks'); }
    return Object.fromEntries(runs.map((run) => [run.name, checkWord(run)]));
  }
  // What a reader that asks by pull request, not by commit, would see: whatever was reported last.
  // Only the planted fault `exercise-3.32` asks this way.
  async lastReported(number) { const pr = this.prs.get(number); return { ...(pr.checks[pr.reportedLast || pr.head] || {}) }; }

  // gates/risk.mjs, as a process: what it printed and how it exited. 2: it could not ask the forge.
  rawRisk(number, raise = 0) {
    const pr = this.prs.get(number);
    this.calls.risk.push({ number, raise });
    if (this.due('risk')) return { status: 2, stdout: '', stderr: 'gh: Bad Gateway (HTTP 502)' };
    // The real rule: people required = tier (0, 1, 2), and a raise lifts the tier, capped at high.
    const more = Math.min(2, pr.tier + raise) - pr.approvals;
    return more <= 0 ? { status: 0, stdout: 'risk: PASS' } : { status: 1, stdout: `risk: FAIL, ${more} more ${more === 1 ? 'person' : 'people'} must approve commit ${pr.head.slice(0, 7)}` };
  }

  async risk(number, { raise = 0 } = {}) { return readRisk(this.rawRisk(number, raise)); }

  rawLabel(number, { add = [], remove = [] }) {
    this.rawApi('label');
    const pr = this.prs.get(number);
    pr.labels = [...new Set([...pr.labels.filter((label) => !remove.includes(label)), ...add])];
  }

  // `key` says what the comment is, so that whoever posts it can ask afterwards whether it arrived.
  rawComment(number, body, key = '') {
    const fault = this.due('comment');
    const pr = this.prs.get(number);
    if (!fault || fault.applied) { pr.comments.push(body); pr.commentKeys.push(key); }
    if (fault) throw http(fault);
  }

  rawCommentKeys(number) { this.rawApi('commented'); return [...this.prs.get(number).commentKeys]; }

  async label(number, change) { try { this.rawLabel(number, change); } catch (error) { throw this.platform(error, 'label'); } }

  async comment(number, body, key = '') { try { this.rawComment(number, body, key); } catch (error) { throw this.platform(error, 'comment'); } }

  async commented(number, key) { try { return Boolean(key) && this.rawCommentKeys(number).includes(key); } catch (error) { throw this.platform(error, 'commented'); } }

  // Something that is not the queue posts a status: it reaches the ruleset like any other.
  plantStatus(sha, context, by = 'another-workflow') {
    this.planted.push({ sha, context, state: 'success', by });
    const dir = path.join(this.origin, 'fake-status', sha);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, context), '');
  }

  async statuses(sha, context) {
    this.api('statuses');
    // Only what the queue's drain set: the checks a staging run reports under the same names are not the queue's status.
    const own = this.calls.status.filter((call) => call.sha === sha && call.context === context).map((call) => ({ state: call.state, by: 'the queue', ours: true }));
    const others = this.planted.filter((status) => status.sha === sha && status.context === context).map((status) => ({ state: status.state, by: status.by, ours: false }));
    return [...own, ...others];
  }

  async setStatus(sha, context, state) { this.api('setStatus'); this.status(sha, context, state); }

  // The status is recorded as asked for; whether it reaches the ruleset is another matter (dropStatus).
  status(sha, context, state, target = '') {
    this.calls.status.push({ sha, context, state, target });
    if (this.dropStatus === context) return;   // planted: the status never reaches the ruleset
    const dir = path.join(this.origin, 'fake-status', sha);
    fs.mkdirSync(dir, { recursive: true });
    if (state === 'success') fs.writeFileSync(path.join(dir, context), '');
    else fs.rmSync(path.join(dir, context), { force: true });   // the latest status for a context is the one that counts
  }

  files(sha) { return this.git(['ls-tree', '-r', '--name-only', sha]).out.split('\n').filter(Boolean); }

  show(sha, file) { return this.git(['show', `${sha}:${file}`]).out; }

  fault(sha) { return this.files(sha).includes('fault.json') ? JSON.parse(this.show(sha, 'fault.json')).fault : ''; }

  // How the build of a commit behaves under traffic, from what its tree contains (queue/production-fake.mjs).
  // Several planted files: the worst of each, as a group is as bad as its worst member.
  traits(sha) {
    if (!/^[0-9a-f]{40}$/.test(String(sha))) return {};
    if (!this.traitsOf.has(sha)) {
      const files = this.files(sha);
      const numbers = (prefix) => files.filter((name) => name.startsWith(prefix)).map((name) => Number(this.show(sha, name)));
      const errors = numbers('plant/errors-');
      const adoptions = numbers('plant/adoptions-');
      // A declaration that cannot be read says nothing about a down: it is taken to have none.
      const declared = (name) => { try { return JSON.parse(this.show(sha, name)).kind; } catch { return ''; } };
      const migrations = files.filter((name) => name.startsWith('plant/migration-')).map((name) => ({ id: name.slice('plant/migration-'.length), kind: declared(name) === 'expand' ? 'expand' : 'contract' }));
      this.traitsOf.set(sha, { ...(errors.length ? { errors: Math.max(...errors) } : {}), ...(adoptions.length ? { adoptions: Math.min(...adoptions) } : {}), migrations });
    }
    return this.traitsOf.get(sha);
  }

  // ---- workflow runs, in GitHub's terms. Each returns { record, jobs, artifacts } as the API would give
  // them, or throws Http when the workflow could not be started. `hidden`: the run never shows up in a list.
  // A record whose status stays `in_progress` never finishes.

  // The pull requests in a group commit, oldest first, read from the commits themselves.
  membersOf(sha, lane) {
    const base = readRef(this.origin, lane.refs.branch);
    if (!base || sha === base) return [];
    return this.git(['log', '--first-parent', '--reverse', '--format=%B%x01', `${base}..${sha}`]).out.split('\x01')
      .map((body) => (body.match(/^Queue-PR: (\d+)$/m) || [])[1]).filter(Boolean).map(Number);
  }

  // One run of the staging workflow on a ref: the gate, on the commit the ref points at.
  rawStaging({ ref, lane = this.lane, nonce = '', prs = null }) {
    const sha = readRef(this.origin, ref);
    const members = prs || (sha ? this.membersOf(sha, lane) : []);
    // The base alone, with no change on it: a control (docs/queue-model.md, section 13).
    const control = Boolean(sha) && sha === readRef(this.origin, lane.refs.branch) && !members.length;
    const lost = this.due('validate', undefined, { control, prs: members });
    const call = { sha, prs: [...members], ref, lane: lane.name, ...(control ? { control: true } : {}) };
    // For a test that changes the estate while staging runs, whichever way in the driver came by.
    this.hooks.onRawStaging?.(call);
    if (lost && lost.what === 'dispatch-refused') {
      this.calls.validate.push({ ...call, run: null, ok: false, infra: lost.what });
      // The words seen on 2026-12-21, when a workflow that had just been renamed was started in the same second.
      throw new Http(lost.status ?? 404, lost.words || `workflow ${WORKFLOWS.staging} not found on the default branch`);
    }
    if (!sha) throw new Http(422, `No ref found for: ${ref}`);
    const id = `staging-${++this.runs}`;
    const branch = ref.replace(/^refs\/heads\//, '');
    const record = { id, path: `.github/workflows/${WORKFLOWS.staging}`, event: 'workflow_dispatch', head_branch: branch, head_sha: sha, run_attempt: 1, check_suite_id: id,
      status: 'completed', conclusion: 'success', triggering_actor: { login: 'github-actions[bot]' }, display_title: `staging ${sha} ${nonce}` };
    const S = VERDICTS.staging;
    const run = { staging: true, record, jobs: [], artifacts: {}, hidden: false };
    this.records.set(id, run);
    if (lost && lost.what === 'run-not-started') { run.hidden = true; this.calls.validate.push({ ...call, run: null, ok: false, infra: lost.what }); return run; }
    if (lost && lost.what === 'run-timeout') { record.status = 'in_progress'; record.conclusion = null; this.calls.validate.push({ ...call, run: id, ok: false, infra: lost.what }); return run; }
    const files = this.files(sha);
    const dies = files.some((name) => name.startsWith('plant/dies-') && !name.startsWith('plant/dies-with-')) || files.filter((name) => name.startsWith('plant/dies-with-')).length > 1;
    if (lost && lost.what === 'report-unreadable') {
      // queue/verdict.mjs failed after the gate, under `set +e`, and what was uploaded is an empty file.
      record.conclusion = 'failure';
      run.jobs = [{ name: 'exec / gate', status: 'completed', conclusion: 'failure', steps: [{ name: 'Run ./.github/actions/validate-group', conclusion: 'failure' }] }, { name: S.selftestJob, status: 'completed', conclusion: 'success', steps: [] }];
      run.artifacts.verdict = '';
      this.calls.validate.push({ ...call, run: id, ok: false, infra: lost.what });
      return run;
    }
    if (lost || dies) {
      // The runner was lost, or the change ended it: no step concluded, no report was uploaded. (A shape
      // written from the documented fields; a lost runner has not been seen here.)
      record.conclusion = 'failure';
      run.jobs = [{ name: 'exec / gate', status: 'completed', conclusion: 'failure', steps: [{ name: 'Run ./.github/actions/validate-group', conclusion: null }] }, { name: S.selftestJob, status: 'completed', conclusion: 'cancelled', steps: [] }];
      this.calls.validate.push({ ...call, run: id, ok: false, infra: lost ? lost.what : 'runner-lost', ...(dies && !lost ? { dies: true } : {}) });
      return run;
    }
    let stage = STAGE_OF[this.fault(sha)] || '';
    for (const file of files.filter((name) => name.startsWith('plant/flaky-'))) {
      const seen = this.flaky.get(file) || 0;
      this.flaky.set(file, seen + 1);
      if (!stage && seen < Number(this.show(sha, file))) stage = 'e2e';
    }
    if (!stage && files.filter((name) => name.startsWith('plant/weight-')).length > 1) stage = 'budget';
    const tree = this.git(['rev-parse', `${sha}^{tree}`]).out;
    const digest = crypto.createHash('sha256').update(tree).digest('hex');
    this.calls.validate.push({ ...call, run: id, ok: !stage, stage });
    run.artifacts.verdict = { sha, tree, verdict: stage ? 'FAIL' : 'PASS', stage: stage || null, digest: stage ? null : digest };
    if (stage) {
      // As staging runs 50380411747 and 50383274094 of this repository ended: report FAIL, both jobs failed.
      record.conclusion = 'failure';
      run.jobs = [{ name: 'exec / gate', status: 'completed', conclusion: 'failure', steps: [{ name: 'Run ./.github/actions/validate-group', conclusion: 'failure' }] }, { name: S.selftestJob, status: 'completed', conclusion: 'failure', steps: [{ name: S.selftestStep, conclusion: 'failure' }] }];
      return run;
    }
    run.jobs = [{ name: 'exec / gate', status: 'completed', conclusion: 'success', steps: [] }, { name: S.selftestJob, status: 'completed', conclusion: 'success', steps: [{ name: S.selftestStep, conclusion: 'success' }] }];
    // The staging workflow reports its checks on the commit it ran on.
    this.status(sha, 'gate', 'success');
    this.status(sha, 'selftest', 'success');
    this.validated.set(id, { sha, digest, attempt: 1, lane: lane.name });
    return run;
  }

  // The staging run, as the driver's forge gives it: what GitHub's record of the run says, read by the
  // same function the real adapter uses.
  async validate({ ref, sha, prs, lane = this.lane }) {
    const at = readRef(this.origin, ref);
    if (at !== sha) throw new Error(`fake forge: ${ref} is ${at || 'absent'}, asked to validate ${sha}`);
    await this.hooks.onValidate?.({ sha, prs });
    let run;
    try { run = this.rawStaging({ ref, lane, prs }); } catch (error) {
      // Refused, in so many words (a 4xx): nothing was started. Anything else may have been accepted: the
      // real adapter then looks for the run, finds none, and says so.
      if (error instanceof Http && answered(error.said())) throw new InfraError('dispatch-refused', `the staging workflow could not be started on ${ref}: ${error.message}`, { where: 'staging' });
      if (error instanceof Http) throw new InfraError('run-not-started', `the staging workflow was started on ${ref} (the start was not answered) and no run appeared; it may still appear`, { where: 'staging' });
      throw error;
    }
    if (run.hidden) throw new InfraError('run-not-started', `the staging workflow was started on ${ref} and no run appeared; it may still appear`, { where: 'staging' });
    const record = run.record.status === 'completed' ? run.record : { ...run.record, conclusion: 'timed-out' };
    if (run.record.status !== 'completed') Object.assign(run.record, { status: 'completed', conclusion: 'cancelled' });   // the real adapter cancels a run it gave up on
    // A report that is not JSON is read as the real adapter reads it: as a report that says nothing.
    const report = typeof run.artifacts.verdict === 'string' ? { unreadable: true } : run.artifacts.verdict || null;
    const said = classifyStaging({ run: record, jobs: run.jobs, verdict: report, names: VERDICTS.staging });
    if (!said.ok) return said;
    const { digest, tree } = run.artifacts.verdict;
    // GitHub's record names the branch a run was on, and a group ref of another lane is not this lane's.
    const elsewhere = ref.startsWith(lane.refs.groupPrefix) ? [] : [`run ${record.id} ran on ${ref}, which is not a group ref of the ${lane.name} lane`];
    return { ok: true, run: record.id, attempt: 1, digest, sha: record.head_sha, tree, unattested: [...this.unattested, ...elsewhere] };
  }

  // One run of a lane's production workflow. `group` takes only the build a staging run validated, and
  // only one validated for that lane. artifacts.served is what the step that asks production wrote down.
  rawProduction({ sha, mode, run, attempt, digest, lane = this.lane, nonce = '' }) {
    const production = this.productions[lane.name];
    const names = lane.name === 'main' ? VERDICTS.production : VERDICTS.labProduction;
    // A planted failure may be for one mode only (`mode`): a group's deploy, or the rollback after it.
    const lost = this.due('deploy', (fault) => !fault.mode || fault.mode === mode);
    const call = { sha, mode, lane: lane.name };
    // For a test that changes the estate while production is being deployed, whichever way in the driver came by.
    this.hooks.onRawProduction?.(call);
    if (lost && lost.what === 'dispatch-refused') {
      this.calls.deploy.push({ ...call, run: null, ok: false, infra: lost.what });
      throw new Http(lost.status ?? 404, lost.words || `workflow ${lane.name === 'main' ? WORKFLOWS.production : WORKFLOWS.labProduction} not found on the default branch`);
    }
    const id = `deploy-${++this.runs}`;
    const record = { id, path: `.github/workflows/${lane.name === 'main' ? WORKFLOWS.production : WORKFLOWS.labProduction}`, event: 'workflow_dispatch', head_branch: lane.name === 'main' ? 'main' : lane.branch, head_sha: sha,
      run_attempt: 1, status: 'completed', conclusion: 'success', display_title: `deploy ${mode} ${sha} ${nonce}` };
    const made = { production: true, record, jobs: [], artifacts: {}, hidden: false };
    this.records.set(id, made);
    const job = (name, conclusion, steps = []) => ({ name, status: 'completed', conclusion, steps });
    const jobs = (build, deploy, verify, step) => [job(names.buildJob, build, build === 'failure' ? [{ name: 'this commit is what the mode is for', conclusion: 'failure' }] : []), job(names.deployJob, deploy),
      job(names.verifyJob, verify, step ? [{ name: step, conclusion: 'failure' }] : [])];
    const want = `${sha} ${id} 1`;
    const was = `${production.serving} ${this.stamps[lane.name].run} ${this.stamps[lane.name].attempt}`;
    // A deployment replaces whatever was in either slot, and takes back out each migration that has a down
    // (queue/production-fake.mjs): this is the way back once the quick one is gone.
    const put = (serving) => { Object.assign(made, production.deploy(serving)); this.stamps[lane.name] = { run: id, attempt: 1 }; this.lastDeploy = { mode, lane: lane.name, sha }; };
    const ends = (conclusion, shape, fields) => { record.conclusion = conclusion; made.jobs = shape; this.calls.deploy.push({ ...call, run: id, ...fields }); return made; };
    if (lost && lost.what === 'run-not-started') {
      made.hidden = true;
      this.calls.deploy.push({ ...call, run: null, ok: false, infra: lost.what });
      // Not lost: late. It sits where nobody can see it until appear() lets it run, with the estate as it is by then.
      if (lost.later) { this.records.delete(id); this.late.push({ sha, mode, run, attempt, digest, lane, nonce }); }
      return made;
    }
    if (lost && lost.what === 'run-timeout') { record.status = 'in_progress'; record.conclusion = null; this.calls.deploy.push({ ...call, run: id, ok: false, infra: lost.what }); return made; }
    // Green, and production was never given the commit.
    if (lost && lost.what === 'deploy-unconfirmed') return ends('success', jobs('success', 'success', 'success'), { ok: true, infra: lost.what });
    if (lost && lost.what === 'deploy-incomplete') {
      // It ended without verifying anything: in the build job, or, with `served`, after the commit was put there.
      if (lost.served) { put(sha); return ends('failure', jobs('success', 'success', 'failure', 'Run npm ci'), { ok: false, infra: lost.what }); }
      return ends('failure', jobs('failure', 'skipped', 'skipped'), { ok: false, infra: lost.what });
    }
    if (lost && lost.what === 'not-served') {
      // The deploy step is green and the edge still serves the earlier deploy: as deploy run 50382350741 of
      // this repository ended (2026-12-18), verify failed at its first question. What it was answered is written down.
      made.artifacts.served = { want, served: was };
      return ends('failure', jobs('success', 'success', 'failure', names.servedStep), { ok: false, infra: lost.what });
    }
    if (lost && lost.what === 'unreadable') {
      put(sha);
      made.artifacts.served = { want, served: 'unreadable' };
      return ends('failure', jobs('success', 'success', 'failure', names.servedStep), { ok: false, infra: lost.what });
    }
    if (mode === 'group') {
      const built = this.validated.get(run);
      if (!built || built.sha !== sha || built.digest !== digest || built.attempt !== attempt || built.lane !== lane.name) {
        // The production workflow refuses a build no staging run vouches for, in its build job, before anything
        // is deployed: as deploy run 50670043332 of this repository ended (2026-12-20). Not a verdict on a change.
        return ends('failure', jobs('failure', 'skipped', 'skipped'), { ok: false, why: 'not the validated build' });
      }
      if (this.fault(sha) === 'wrong-sha') {
        // The build this run deployed is what production serves, and it says it is another commit.
        put(`0000000-not-${sha}`);
        made.artifacts.served = { want, served: `0000000-not-${sha} ${id} 1` };
        return ends('failure', jobs('success', 'success', 'failure', names.servedStep), { ok: false });
      }
      put(sha);
      return ends('success', jobs('success', 'success', 'success'), { ok: true });
    }
    // A sync is a person's, before a halt is cleared: of the head of the lane's branch, and of no other. The
    // workflow asks the branch itself, in the same step that asks the tag for a rollback.
    if (mode === 'sync' && sha !== readRef(this.origin, lane.refs.branch)) {
      return ends('failure', jobs('failure', 'skipped', 'skipped'), { ok: false, why: 'not the head of the lane\'s branch' });
    }
    // A rollback is of the commit the production tag names, and of no other: the workflow asks the tag itself.
    if (mode !== 'group' && mode !== 'sync' && sha !== readRef(this.origin, lane.refs.production)) {
      return ends('failure', jobs('failure', 'skipped', 'skipped'), { ok: false, why: 'not the production tag' });
    }
    if (this.failRollback) {
      put('unknown');
      made.artifacts.served = { want, served: `unknown ${id} 1` };
      return ends('failure', jobs('success', 'success', 'failure', names.servedStep), { ok: false });
    }
    put(sha);
    return ends('success', jobs('success', 'success', 'success'), { ok: true });
  }

  // The production deploy, as the driver's forge gives it.
  async deploy({ sha, mode, run, attempt, digest, lane = this.lane }) {
    await this.hooks.onDeploy?.({ sha, mode, lane: lane.name });
    let made;
    try { made = this.rawProduction({ sha, mode, run, attempt, digest, lane }); } catch (error) {
      if (error instanceof Http && answered(error.said())) throw new InfraError('dispatch-refused', `the ${mode} deploy of ${sha} could not be started: ${error.message}`, { where: 'production' });
      if (error instanceof Http) throw new InfraError('run-not-started', `the ${mode} deploy of ${sha} was started (the start was not answered) and no run appeared; it may still appear`, { where: 'production' });
      throw error;
    }
    if (made.hidden) throw new InfraError('run-not-started', `the ${mode} deploy of ${sha} was started and no run appeared; it may still appear`, { where: 'production' });
    const record = made.record.status === 'completed' ? made.record : { ...made.record, conclusion: 'timed-out' };
    if (made.record.status !== 'completed') Object.assign(made.record, { status: 'completed', conclusion: 'cancelled' });   // the real adapter cancels a run it gave up on
    return { ...classifyDeploy({ run: record, jobs: made.jobs, names: lane.name === 'main' ? VERDICTS.production : VERDICTS.labProduction, report: made.artifacts.served || null }), attempt: 1, took: made.took ?? null, down: made.down || [] };
  }

  // A run that was started and never seen is let happen now: it appears, and does what it was asked to do to
  // the estate as it is by now. `going: true` leaves it in progress instead, for a door to find.
  // `queued: true`: it appears and has done nothing yet: production is untouched until proceed() lets it go on.
  appear({ going = false, queued = false } = {}) {
    const late = this.late.splice(0);
    for (const asked of late) {
      if (queued) {
        const id = `deploy-${++this.runs}`;
        const file = asked.lane.name === 'main' ? WORKFLOWS.production : WORKFLOWS.labProduction;
        this.records.set(id, { production: true, waiting: asked, jobs: [], artifacts: {}, hidden: false, record: { id, path: `.github/workflows/${file}`, event: 'workflow_dispatch', head_sha: asked.sha, run_attempt: 1, status: 'queued', conclusion: null, display_title: `deploy ${asked.mode} ${asked.sha} ${asked.nonce}` } });
        continue;
      }
      const made = this.rawProduction(asked);
      if (going) Object.assign(made.record, { status: 'in_progress', conclusion: null });
    }
    return late.length;
  }

  // The runs that appeared queued go on now: each does what it was asked to do, to the estate as it is by now.
  proceed() {
    let went = 0;
    for (const [id, run] of [...this.records]) {
      if (!run.waiting) continue;
      this.records.delete(id);
      this.rawProduction(run.waiting);
      went++;
    }
    return went;
  }

  // The production runs of a lane that are queued or going, as the list of runs has them.
  rawProductionGoing(lane = this.lane) {
    const file = `.github/workflows/${lane.name === 'main' ? WORKFLOWS.production : WORKFLOWS.labProduction}`;
    const going = [...this.records.values()].filter((run) => run.production && !run.hidden && run.record.path === file && run.record.status !== 'completed').map((run) => run.record.id);
    // A candidate in a slot is a rollout that is going, whatever share of traffic it has: at none, what
    // production answers does not show it. The door is asked before a run places anything, so this one is
    // somebody else's: an earlier run's that appeared late, another run's, or a person's.
    const production = this.productions[lane.name];
    return production.candidate ? [...going, production.placedBy || 'candidate'] : going;
  }

  async productionBusy(lane = this.lane) { return this.rawProductionGoing(lane); }

  // What production answers when asked which build it serves, as version.json has it. Throws when nobody answers.
  rawServing(lane = this.lane) {
    if (this.due('productionServing')) throw new Http(503, WORDS[503]);
    const stamp = this.stamps[lane.name];
    // At rest that is a commit. In the middle of a rollout it names both slots and the weight, and is not one.
    return { sha: this.productions[lane.name].answer(), deploy: { run_id: stamp.run, run_attempt: stamp.attempt } };
  }

  // null: nobody can say (the one answer that is not a commit).
  async productionServing(lane = this.lane) { try { return this.rawServing(lane).sha; } catch (error) { if (error instanceof Http) return null; throw error; } }

  // ---- a rollout judged on telemetry (queue/rollout.mjs). The calls exist on this stand-in only: the real
  // adapter answers that its productions cannot roll out, and the driver stops there. They are still in two
  // layers, as everything else here is. What happens, and every planted failure, is decided in the raw
  // methods, in the terms of what is being talked to (a router, a telemetry provider: an HTTP status). What
  // that means to the driver is decided above them. An adapter written later for a real router and a real
  // provider would sit where the methods without `raw` sit, and meet the same failures.

  // Can this lane's production hold two builds and split traffic between them?
  rollsOut(lane = this.lane) { return Boolean(lane.rollout); }

  step(op, lane, fields = {}) { this.calls.rollout.push({ op, lane: lane.name, ...fields }); }

  // One of the rollout's calls, in the callee's terms: HTTP 502 (503 from the telemetry provider) if one is
  // planted. With `applied`, the call does its work first and the failure is its answer: work() is run, then it throws.
  rawCall(op, lane, work = () => undefined) {
    const fault = this.due(op);
    if (!fault) return work();
    if (fault.applied) work();
    this.step(op, lane, { failed: true, ...(fault.applied ? { applied: true } : {}) });
    throw new Http(op === 'telemetry' ? 503 : 502, WORDS[op === 'telemetry' ? 503 : 502]);
  }

  // The validated build into the candidate slot, taking no traffic. As for a deploy: only the build a staging
  // run of this lane validated. Its migrations are applied, and a marker carrying the commit is written.
  rawCandidate({ sha, run, attempt, digest, lane = this.lane }) {
    return this.rawCall('candidate', lane, () => {
      const production = this.productions[lane.name];
      const id = `candidate-${++this.runs}`;
      const built = this.validated.get(run);
      if (!built || built.sha !== sha || built.digest !== digest || built.attempt !== attempt || built.lane !== lane.name) {
        this.step('candidate', lane, { sha, ok: false, why: 'not the validated build' });
        throw new Http(422, `candidate deployment ${id} refused ${sha}: not the validated build`);
      }
      const { migrations } = production.place(sha, id);
      this.step('candidate', lane, { sha, ok: true, run: id, migrations });
      return { id, migrations };
    });
  }

  rawMarkers(lane = this.lane) { return this.rawCall('markers', lane, () => this.productions[lane.name].markers.map((marker) => ({ ...marker }))); }

  // Verification traffic to the candidate, labelled as such. What comes back is who answered: the commit
  // it serves and the run that put it there; or nobody; or the stable slot.
  rawProbe({ sha, lane = this.lane }) {
    return this.rawCall('probe', lane, () => {
      const sent = this.productions[lane.name].probe();
      if (sent.serves === sha && this.fault(sha) === 'wrong-sha') sent.serves = `0000000-not-${sha}`;
      this.step('probe', lane, { sha, ...sent });
      return sent;
    });
  }

  rawWeight({ to, lane = this.lane }) { return this.rawCall('weight', lane, () => { this.productions[lane.name].weight = to; this.step('weight', lane, { to }); }); }

  // What the telemetry provider has for each slot since a minute. Unreadable (plant('telemetry')) is the
  // provider failing, and is not the same as its answering with nothing for a slot (rig.missing), or with
  // something that is not counts (rig.corrupt).
  rawTelemetry({ since, lane = this.lane }) {
    return this.rawCall('telemetry', lane, () => { this.step('telemetry', lane, { since }); return this.productions[lane.name].telemetry(since); });
  }

  rawPromote({ sha, lane = this.lane }) {
    return this.rawCall('promote', lane, () => {
      const production = this.productions[lane.name];
      if (production.candidate !== sha) throw new Http(422, `the candidate slot holds ${production.candidate || 'nothing'}, not ${sha}`);
      production.promote();
      const id = `promote-${++this.runs}`;
      this.stamps[lane.name] = { run: id, attempt: 1 };
      this.lastDeploy = { mode: 'group', lane: lane.name, sha };
      // Production has now served the commit, all of it: the same fact a verified deploy records.
      this.calls.deploy.push({ run: id, sha, mode: 'group', ok: true, lane: lane.name, rollout: true });
      this.step('promote', lane, { sha });
      return { id };
    });
  }

  rawSlots(lane = this.lane) { return this.rawCall('slots', lane, () => this.productions[lane.name].slots()); }

  // The quick way back: all traffic to the stable slot, the candidate dropped, each migration with a down
  // taken out. Asked when there is no candidate it does nothing and says so (`done: false`). `failRollback`:
  // it is carried out and what the stable slot then serves is not what it should be.
  rawAbandon({ lane = this.lane } = {}) {
    return this.rawCall('abandon', lane, () => {
      const production = this.productions[lane.name];
      const from = production.candidate;
      const { down, took, done } = production.abandon();
      if (!done) { this.step('abandon', lane, { from: null, down: [], ok: true, nothing: true }); return { id: null, ok: true, took, down, done }; }
      const id = `abandon-${++this.runs}`;
      const ok = !this.failRollback;
      if (!ok) production.serving = 'unknown';
      this.stamps[lane.name] = { run: id, attempt: 1 };
      this.calls.deploy.push({ run: id, sha: production.serving, mode: 'rollback', ok, lane: lane.name, rollout: true });
      this.step('abandon', lane, { from, down, ok });
      return { id, ok, took, down, done };
    });
  }

  // Who put a label on a pull request, as the forge records it, or null if nobody can say. A test gives it
  // with labelled(number, label, who).
  labelled(number, label, who) {
    const pr = this.prs.get(number);
    if (!pr.labels.includes(label)) pr.labels.push(label);
    (pr.labelledBy ||= {})[label] = who;
  }

  rawLabelledBy(number, label) { this.rawApi('labelledBy'); return this.prs.get(number).labelledBy?.[label] || null; }

  // The same calls, as the driver's forge. A server error is the platform's failure; from the telemetry
  // provider it has its own name, because what follows from it is the rollout's to decide.
  asked(where, work, what = 'forge-unavailable') {
    try { return work(); } catch (error) {
      if (error instanceof Http && error.status >= 500) throw new InfraError(what, `${where} answered ${error.message}`, { where: 'production' });
      throw error;
    }
  }

  async candidate({ sha, run, attempt, digest, lane = this.lane }) {
    // The group's deployment, in another form: whatever a test plants while a group is deployed happens here too.
    await this.hooks.onDeploy?.({ sha, mode: 'group', lane: lane.name });
    try {
      const made = this.asked('the candidate deployment', () => this.rawCandidate({ sha, run, attempt, digest, lane }));
      return { ok: true, run: made.id, attempt: 1, migrations: made.migrations };
    } catch (error) {
      // Refused before anything was placed: the pipeline refusing, not a verdict on a change.
      if (error instanceof Http) return { ok: false, class: CLASS.infra, what: 'deploy-incomplete', run: null, attempt: 1, detail: error.words };
      throw error;
    }
  }

  async markers(lane = this.lane) { return this.asked('the deployment markers', () => this.rawMarkers(lane)); }

  async probe({ sha, lane = this.lane }) { return this.asked('the verification of the candidate', () => this.rawProbe({ sha, lane })); }

  async labelledBy(number, label) { try { return this.rawLabelledBy(number, label); } catch (error) { throw this.platform(error, 'labelledBy'); } }

  async weight({ to, lane = this.lane }) { return this.asked('the router', () => this.rawWeight({ to, lane })); }

  // Wait, while people visit. Here the minutes are made, not waited for.
  async bake({ minutes, lane = this.lane }) { this.productions[lane.name].bake(minutes); this.step('bake', lane, { minutes }); await this.hooks.onBake?.({ minutes, lane: lane.name }); }

  async telemetry({ since, lane = this.lane }) { return this.asked('the telemetry provider', () => this.rawTelemetry({ since, lane }), 'telemetry-unavailable'); }

  async promote({ sha, lane = this.lane }) {
    try {
      const made = this.asked('the promotion', () => this.rawPromote({ sha, lane }));
      await this.hooks.onPromote?.({ sha, lane: lane.name });
      return { ok: true, run: made.id, attempt: 1 };
    } catch (error) {
      if (error instanceof Http) return { ok: false, class: CLASS.infra, what: 'deploy-unconfirmed', detail: error.words };
      throw error;
    }
  }

  async slots(lane = this.lane) { return this.asked('the slots of production', () => this.rawSlots(lane)); }

  async abandon({ lane = this.lane } = {}) {
    const made = this.asked('the router', () => this.rawAbandon({ lane }));
    return made.ok ? { ok: true, run: made.id, attempt: 1, took: made.took, down: made.down, done: made.done } : { ok: false, class: CLASS.change, stage: 'production', run: made.id, attempt: 1 };
  }

  async continueLater() { this.continued = true; }

  async wait() {}

  actor() { return 'owner'; }
}
