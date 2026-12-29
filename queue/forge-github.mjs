// GitHub, as the queue driver uses it: `gh` with the workflow token, nothing else.
// The driver never takes anything from the event that started it; every fact is read
// here, from the API, at the moment it is needed.
//
// One of these serves one lane (queue/lanes.mjs). The main lane's production is the public
// site, deployed by 60-env-production.yml. The lab lane's is a mock: 61-env-lab.yml serves the
// validated build on loopback in a runner and verifies it there, so "what production serves"
// is read from GitHub's record of that workflow's runs, not from a URL.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { LABEL } from './driver.mjs';
import { WORKFLOWS, VERDICTS } from './names.mjs';
import { InfraError, isInfra, classifyStaging, classifyDeploy, checkWord, readRisk, answered } from './failure.mjs';
import { attest, ownStatus, runIdOf } from './attest.mjs';
import { LANES } from './lanes.mjs';

// Everything this file does outside its own process goes through one of these, so that a stand-in for
// GitHub can be put underneath it (queue/github-stub.mjs) and the adapter itself, not a copy of what it
// is believed to do, is what the fault cases run against. Every call has an end: a `gh` that does not
// answer is killed, a fetch is aborted, and both are then the platform not answering.
export function realTransport(env = process.env, cwd = process.cwd()) {
  return {
    gh(args, { input, seconds = 120 } = {}) {
      const result = spawnSync('gh', args, { env, cwd, input, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: seconds * 1000 });
      if (result.error?.code === 'ETIMEDOUT') return { status: 124, stdout: '', stderr: `gh ${args[0]}: no answer in ${seconds} seconds (timeout)` };
      if (result.error) throw result.error;
      return { status: result.status, stdout: result.stdout, stderr: result.stderr };
    },
    // The JSON at a URL, or null when the server answered and said no. Throws when nothing answered in 15 seconds.
    async getJson(url) {
      const response = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(15000) });
      return response.ok ? response.json() : null;
    },
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    pause(seconds) { spawnSync('sleep', [String(seconds)]); },
    now: () => Date.now(),
    // gates/risk.mjs, from this checkout, which is main's: what it printed and how it exited.
    risk(number, raise, repo) {
      if (!fs.existsSync(path.join(cwd, 'gates/risk.mjs'))) throw new Error('gates/risk.mjs is not on main: the queue cannot run the risk rule, so it admits nothing');
      const result = spawnSync('node', ['gates/risk.mjs', '--pr', String(number), '--repo', repo, '--raise', String(raise)], { cwd, env: { ...env, GITHUB_STEP_SUMMARY: '' }, encoding: 'utf8', timeout: 120000 });
      return { status: result.status ?? 124, stdout: result.stdout || '', stderr: result.stderr || '' };
    },
    git(args) { return spawnSync('git', args, { cwd, encoding: 'utf8' }).stdout.trim(); },
  };
}
const ROLES = ['read', 'triage', 'write', 'maintain', 'admin'];

export class GitHubForge {
  constructor(env = process.env, lane = LANES.main, { transport, cwd = process.cwd() } = {}) {
    this.env = env;
    this.lane = lane;
    this.t = transport || realTransport(env, cwd);
    // The branch this run is on: the copy of the workflows it starts others from.
    this.ref = env.GITHUB_REF_NAME || 'main';
    this.repo = env.GITHUB_REPOSITORY || this.t.gh(['repo', 'view', '--json', 'nameWithOwner', '-q', '.nameWithOwner']).stdout.trim();
    if (!this.repo) throw new Error('GITHUB_REPOSITORY is not set, and `gh repo view` could not name the repository');
    const [owner, name] = this.repo.split('/');
    this.url = env.PRODUCTION_URL || `https://${owner}.github.io/${name}/`;
    this.runUrl = env.GITHUB_RUN_ID ? `${env.GITHUB_SERVER_URL || 'https://github.com'}/${this.repo}/actions/runs/${env.GITHUB_RUN_ID}` : undefined;
  }

  // A call that fails because the server failed, or did not answer, is the platform's failure
  // (queue/failure.mjs): the driver ends its run for it and ejects nothing. A 4xx is an answer, and
  // is thrown as it is: it is a refusal or a bug in the request, and trying again would not change it.
  gh(args, { ok = [0], input, seconds } = {}) {
    const result = this.t.gh(args, { input, seconds });
    if (!ok.includes(result.status)) {
      const said = `gh ${args.slice(0, 4).join(' ')}: exit ${result.status}: ${result.stderr.trim().split('\n')[0] || 'no words'}`;
      if (this.serverFailed(result.stderr)) throw new InfraError('forge-unavailable', said);
      throw new Error(`gh ${args.join(' ')}: exit ${result.status}\n${result.stderr}`);
    }
    return { status: result.status, out: result.stdout.trim(), err: result.stderr.trim() };
  }

  // Was the call answered? Only an explicit HTTP 4xx that is not a rate limit is an answer (queue/failure.mjs).
  // Anything else, words with no status in them included, is the platform.
  serverFailed(stderr) { return !answered(stderr); }

  // Reads are retried here: a run waits on GitHub for many minutes, and one failed poll must not
  // kill a driver that has a group in production. Five tries, then it is the platform's failure.
  // Writes are not retried here, so nothing is posted twice; the driver decides which of them are
  // safe to repeat (Driver.patient).
  read(args) {
    for (let tries = 1; ; tries++) {
      const result = this.gh(args, { ok: [0, 1, 124] });
      if (result.status === 0) return result.out;
      if (answered(result.err)) throw new Error(`gh ${args.join(' ')}: ${result.err}`);
      if (tries === 5) throw new InfraError('forge-unavailable', `gh ${args.slice(0, 4).join(' ')} failed ${tries} times: ${result.err.split('\n')[0] || 'no words'}`);
      this.t.pause(5 * tries);
    }
  }

  get(route) { return JSON.parse(this.read(['api', `repos/${this.repo}/${route}`])); }

  pages(route) { return JSON.parse(this.read(['api', '--paginate', '--slurp', `repos/${this.repo}/${route}`]) || '[]').flat(); }

  // Every open pull request, whatever its base: its head, where to fetch it, the branch it is on (when that
  // branch is in this repository), the branch it is based on, and the heads it had and force-pushed away.
  // GitHub records a force push with the commit it replaced; a head that was only pushed over is still
  // inside the present head, and nothing records that it was one. One GraphQL call a page: the REST list
  // of pull requests does not carry the force pushes.
  async openHeads() {
    const [owner, name] = this.repo.split('/');
    const query = `query($owner: String!, $name: String!, $endCursor: String) {
      repository(owner: $owner, name: $name) {
        pullRequests(states: OPEN, first: 50, after: $endCursor) {
          pageInfo { hasNextPage endCursor }
          nodes {
            number headRefOid headRefName baseRefName isCrossRepository
            timelineItems(itemTypes: [HEAD_REF_FORCE_PUSHED_EVENT], last: 100) { nodes { ... on HeadRefForcePushedEvent { beforeCommit { oid } } } }
          }
        }
      }
    }`;
    const pages = JSON.parse(this.read(['api', 'graphql', '--paginate', '--slurp', '-f', `query=${query}`, '-f', `owner=${owner}`, '-f', `name=${name}`]) || '[]');
    return pages.flatMap((page) => page.data.repository.pullRequests.nodes).map((pr) => ({
      number: pr.number, head: pr.headRefOid, fetchRef: `refs/pull/${pr.number}/head`, base: pr.baseRefName,
      ref: pr.isCrossRepository ? null : pr.headRefName,
      replaced: pr.timelineItems.nodes.map((event) => event.beforeCommit?.oid).filter(Boolean),
    }));
  }

  post(route, body, method = 'POST') { return this.gh(['api', '-X', method, `repos/${this.repo}/${route}`, '--input', '-'], { input: JSON.stringify(body) }).out; }

  // ---- pull requests

  async queued() {
    const issues = this.pages(`issues?state=open&labels=${encodeURIComponent(LABEL.queue)}&per_page=100`).filter((issue) => issue.pull_request);
    return issues.map((issue) => {
      const pr = this.get(`pulls/${issue.number}`);
      // Order is the last time `queue` was added: taking the label off and putting it back gives up the place.
      const added = this.pages(`issues/${issue.number}/events?per_page=100`).filter((event) => event.event === 'labeled' && event.label?.name === LABEL.queue).map((event) => Date.parse(event.created_at));
      return {
        number: pr.number, title: pr.title, head: pr.head.sha, fetchRef: `refs/pull/${pr.number}/head`, base: pr.base.ref, draft: pr.draft,
        labels: pr.labels.map((label) => label.name), labeledAt: added.length ? Math.max(...added) : Date.parse(pr.created_at),
        // When `queue` was last added, as a time: how long a head has waited for a check that has not reported.
        queuedAt: added.length ? Math.max(...added) : Date.parse(pr.created_at),
      };
    });
  }

  async pr(number) {
    const pr = this.get(`pulls/${number}`);
    return { number, state: pr.merged ? 'merged' : pr.state, head: pr.head.sha, labels: pr.labels.map((label) => label.name) };
  }

  // The latest run of each check on a commit: success, failure or pending.
  async checks(sha) {
    const latest = new Map();
    for (const run of this.pages(`commits/${sha}/check-runs?per_page=100`).flatMap((page) => page.check_runs || page)) {
      if (!latest.has(run.name) || latest.get(run.name).id < run.id) latest.set(run.name, run);
    }
    // Only `failure` is a verdict. A check that was cancelled, timed out or went stale has not reported (checkWord).
    return Object.fromEntries([...latest].map(([name, run]) => [name, checkWord(run)]));
  }

  // The risk rule, run from this checkout, which is main: how many people must approve
  async risk(number, { raise = 0 } = {}) { return readRisk(this.t.risk(number, raise, this.repo)); }

  // Taking a label off answers 404 when the label was not on: that is the state asked for. Any other
  // refusal is an error, and a server that failed is the platform's failure, to be asked again: until
  // 2026-12-24 every failure here was taken for "it was not on", and a change the queue had ejected
  // kept its `queue` label, to be ejected and told again by the next run.
  async label(number, { add = [], remove = [] }) {
    for (const name of remove) {
      const args = ['api', '-X', 'DELETE', `repos/${this.repo}/issues/${number}/labels/${encodeURIComponent(name)}`];
      const result = this.gh(args, { ok: [0, 1, 124] });
      if (result.status === 0 || /HTTP 404/.test(result.err)) continue;
      if (!answered(result.err)) throw new InfraError('forge-unavailable', `taking ${name} off #${number}: ${result.err.split('\n')[0] || 'no words'}`);
      throw new Error(`gh ${args.join(' ')}: ${result.err}`);
    }
    if (add.length) this.post(`issues/${number}/labels`, { labels: add });
  }

  // `key` says what the comment is. It goes into the body as an HTML comment nobody sees, so that after a
  // call that failed the driver can ask whether the comment arrived before it posts it again.
  async comment(number, body, key = '') {
    const marked = key ? `${body}\n\n<!-- queue:${key} -->` : body;
    this.post(`issues/${number}/comments`, { body: this.runUrl ? `${marked}\n\n<sub>[queue run](${this.runUrl})</sub>` : marked });
  }

  async commented(number, key) {
    if (!key) return false;
    return this.pages(`issues/${number}/comments?per_page=100`).some((comment) => (comment.body || '').includes(`<!-- queue:${key} -->`));
  }

  // Every status with this name on the commit, and whether a run of the queue set it. A status
  // carries no proof of which workflow posted it, only a link; the link is followed and checked.
  async statuses(sha, context, lane = this.lane) {
    const runs = new Map();
    const runOf = (id) => {
      // A run that is not there (404) vouches for nothing. A read that failed is not that: it is the platform,
      // and the queue's own status must not be called foreign because GitHub did not answer.
      if (id && !runs.has(id)) { try { runs.set(id, this.get(`actions/runs/${id}`)); } catch (error) { if (isInfra(error) || !/HTTP 404/.test(error.message)) throw error; runs.set(id, null); } }
      return id ? runs.get(id) : null;
    };
    return this.pages(`commits/${sha}/statuses?per_page=100`).filter((status) => status.context === context)
      .map((status) => ({ state: status.state, by: status.creator?.login || 'unknown', url: status.target_url || '', ours: ownStatus({ status, run: runOf(runIdOf(status.target_url)), lane }) }));
  }

  async setStatus(sha, context, state, description) {
    this.post(`statuses/${sha}`, { state, context, description: description.slice(0, 140), ...(this.runUrl ? { target_url: this.runUrl } : {}) });
  }

  // ---- runs of the two workflows the queue starts

  // Start a workflow and wait for it. The run is found by a nonce in its name, so two
  // runs on the same commit (a retry) are never confused.
  //
  // The workflow is started ONCE. Every wait after that has an end, and each end is the platform's
  // failure, never a change's:
  //   the start is refused (a 4xx)   nothing was started: `dispatch-refused`. The driver decides whether to ask again.
  //   the start is not answered      it may have been accepted, so the run is looked for all the same
  //   no run appears                 three minutes; then `run-not-started`. The run may still appear.
  //   a poll fails                   it is not the end of the wait: the run is asked about again until its time is up
  //   the run does not finish        `minutes`; it is cancelled and reported as `timed-out`
  // Once the start was not refused, nothing here says "try again": a second run beside one that may be
  // going is how one nonce comes to name two runs.
  async runWorkflow(file, ref, inputs, { minutes }) {
    const nonce = crypto.randomUUID().slice(0, 8);
    const look = (ask) => { try { return ask(); } catch (error) { if (isInfra(error)) return null; throw error; } };
    const find = () => this.get(`actions/workflows/${file}/runs?event=workflow_dispatch&per_page=30`).workflow_runs.find((candidate) => (candidate.display_title || candidate.name || '').includes(nonce)) || null;
    const start = ['workflow', 'run', file, '--repo', this.repo, '--ref', ref, ...Object.entries({ ...inputs, nonce }).filter(([, value]) => value !== null && value !== undefined && value !== '').flatMap(([key, value]) => ['-f', `${key}=${value}`])];
    const started = this.gh(start, { ok: [0, 1, 124] });
    if (started.status !== 0 && !this.serverFailed(started.err)) throw new InfraError('dispatch-refused', `${file} could not be started on ${ref}: ${started.err.split('\n')[0] || 'no words'}`);
    // Three minutes by the clock, however long each look takes: a look is a read with five tries of its own.
    let run = null;
    const appearBy = this.t.now() + 180000;
    while (!run && this.t.now() < appearBy) {
      await this.t.sleep(5000);
      run = look(find);
    }
    if (!run) throw new InfraError('run-not-started', `${file} was started on ${ref}${started.status === 0 ? '' : ' (the start was not answered)'} and no run appeared within three minutes; it may still appear`);
    const deadline = this.t.now() + minutes * 60000;
    while (run.status !== 'completed') {
      if (this.t.now() > deadline) {
        // Asked to stop. Whether it stopped is another matter: a cancel that failed leaves the run going.
        const cancel = this.gh(['run', 'cancel', String(run.id), '--repo', this.repo], { ok: [0, 1, 124] });
        return { id: run.id, conclusion: 'timed-out', cancelled: cancel.status === 0, head: run.head_sha, attempt: run.run_attempt, record: run };
      }
      await this.t.sleep(15000);
      run = look(() => this.get(`actions/runs/${run.id}`)) || run;
    }
    // A re-run keeps the id and raises the attempt, so the attempt is part of which run this was.
    return { id: run.id, conclusion: run.conclusion, head: run.head_sha, attempt: run.run_attempt, record: run };
  }

  // One JSON file a run uploaded as an artifact. null: the run uploaded none, which is a fact about the run.
  // A download that failed is not that fact: it is tried three times, and then it is the platform's failure
  // ("no report" on staging is what makes a group a suspect; GitHub not answering must not).
  artifact(run, name, file) {
    for (let tries = 1; ; tries++) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));
      try {
        const got = this.gh(['run', 'download', String(run), '--repo', this.repo, '-n', name, '-D', dir], { ok: [0, 1, 124], seconds: 300 });
        if (got.status === 0) {
          if (!fs.existsSync(path.join(dir, file))) return null;
          // A report that is there and is not JSON (an empty file, when the step that writes it failed) says
          // nothing. It is handed on as that, and read as a run with no verdict: it must not end the driver.
          try { return JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')); } catch { return { unreadable: true }; }
        }
        if (/no artifact matches|no valid artifacts found|HTTP 404/i.test(got.err)) return null;
        if (tries === 3) throw new InfraError('forge-unavailable', `the ${name} report of run ${run} could not be downloaded in ${tries} tries: ${got.err.split('\n')[0] || 'no words'}`);
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
      this.t.pause(5 * tries);
    }
  }

  // The jobs of one attempt of a run, with their steps: where a run that did not succeed stopped.
  jobsOf(run) { return this.get(`actions/runs/${run.id}/attempts/${run.attempt}/jobs?per_page=100`).jobs || []; }

  // The staging workflow on the group ref: the gate (and the gate's selftest) on exactly that commit.
  // The run reports what it checked out and the digest of what it built; the driver compares.
  //
  // What a run that did not pass says about the group is decided by classifyStaging (queue/failure.mjs):
  // the gate's own report saying FAIL, or the selftest step failing, is a verdict. A run that timed out,
  // or ended before the gate reported, is the platform's failure and is returned as that.
  async validate({ ref, lane = this.lane }) {
    const branch = ref.replace(/^refs\/heads\//, '');
    const run = await this.runWorkflow(WORKFLOWS.staging, branch, {}, { minutes: 40 });
    const verdict = run.conclusion === 'timed-out' ? null : this.artifact(run.id, 'verdict', 'verdict.json');
    const passedGate = verdict?.verdict === 'PASS';
    const said = classifyStaging({ run: { id: run.id, conclusion: run.conclusion, cancelled: run.cancelled }, jobs: passedGate && run.conclusion !== 'success' ? this.jobsOf(run) : [], verdict, names: VERDICTS.staging });
    if (!said.ok) return said;
    // Which commit the run was on comes from GitHub, not from the run's own report: the report is
    // written by code in the group. The tree follows from the commit. Both must also match the report.
    const tree = this.t.git(['rev-parse', `${run.head}^{tree}`]);
    const agrees = verdict.sha === run.head && verdict.tree === tree;
    // Is this run, at this attempt, the one thing that vouches for the commit? Read back from GitHub's own record.
    const checkRuns = this.pages(`commits/${run.head}/check-runs?filter=all&per_page=100`).flatMap((page) => page.check_runs || page);
    // Where the group ref is now. Gone (404) is an answer, and the attestation says what it means. A read
    // that failed is the platform: it must not come out as "the group ref has moved or is gone".
    let groupHead = null;
    try { groupHead = this.get(`git/ref/heads/${branch}`).object.sha; } catch (error) { if (isInfra(error) || !/HTTP 404/.test(error.message)) throw error; groupHead = null; }
    const unattested = attest({ run: run.record, checkRuns, sha: run.head, attempt: run.attempt, groupRefs: { [branch]: groupHead }, lane });
    return { ok: true, run: run.id, attempt: run.attempt, digest: verdict.digest, sha: agrees ? run.head : `${run.head} (the run) and ${verdict.sha} (its report)`, tree, unattested };
  }

  // The production workflow: `group` takes the build that staging run made; `rollback` puts the production tag's commit back.
  // The main lane's is always main's copy. The lab lane's mock is started from the branch this run is on, so a
  // drain running from `lab` exercises lab's copy of it.
  async deploy({ sha, mode, run, attempt, digest, lane = this.lane }) {
    const [file, ref] = lane.name === 'main' ? [WORKFLOWS.production, 'main'] : [WORKFLOWS.labProduction, this.ref];
    const result = await this.runWorkflow(file, ref, { sha, mode, artifact_run: run, artifact_attempt: attempt, digest }, { minutes: 40 });
    // Only a verification step that failed is production saying no (classifyDeploy, queue/failure.mjs). A run
    // that stopped anywhere else verified nothing, and production may or may not hold the commit.
    // The step that asks what production serves can fail for the build, for the deploy or for nobody answering;
    // what it was answered is in the artifact `served`, and that report is what says which.
    const failed = result.conclusion !== 'success' && result.conclusion !== 'timed-out';
    const said = classifyDeploy({ run: { id: result.id, conclusion: result.conclusion, cancelled: result.cancelled }, jobs: failed ? this.jobsOf(result) : [], names: lane.name === 'main' ? VERDICTS.production : VERDICTS.labProduction, report: failed ? this.artifact(result.id, 'served', 'served.json') : null });
    return { ...said, attempt: result.attempt };
  }

  // What the mock production serves: the commit of the last run of 61-env-lab.yml that got as far as deploying.
  // A run names its commit in its title. One that deployed and then failed to verify leaves production on a
  // build nobody vouches for; one that was refused before deploying changed nothing; one still going leaves it in doubt.
  mockServing() {
    const runs = this.get(`actions/workflows/${WORKFLOWS.labProduction}/runs?event=workflow_dispatch&per_page=30`).workflow_runs;
    for (const run of runs) {
      const sha = ((run.display_title || run.name || '').match(/\b[0-9a-f]{40}\b/) || [])[0];
      if (!sha) continue;
      if (run.status !== 'completed') return null;
      if (run.conclusion === 'success') return sha;
      const jobs = this.get(`actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=30`).jobs || [];
      if (jobs.some((job) => job.name === 'lab production / deploy' && job.conclusion === 'success')) return `unverified-${sha}`;
    }
    return null;
  }

  // A rollout judged on telemetry (queue/rollout.mjs) needs a production that holds two builds and splits
  // traffic between them. Neither production here does: the public site is one static site, and the lab
  // lane's mock (61-env-lab.yml) has one slot. The driver refuses ROLLOUT=telemetry on this answer, before
  // it moves anything; it does not verify the old way in its place.
  rollsOut() { return false; }

  // What the public URL serves, read a few times because the edge can lag a deploy. null: could not tell.
  // `expect`: the commit the caller has reason to think is there (a group just deployed); otherwise the
  // production tag's. The reads stop early when that is what is served, and never go on past six.
  async productionServing(lane = this.lane, { expect } = {}) {
    if (lane.name !== 'main') return this.mockServing();
    const expected = expect || this.t.git(['rev-parse', '-q', '--verify', 'refs/seen/tags/production^{commit}']);
    let served = null;
    for (let tries = 0; tries < 6; tries++) {
      try { served = (await this.t.getJson(new URL(`version.json?${this.t.now()}`, this.url)))?.sha || null; } catch { served = null; }
      if (served && (!expected || served === expected)) return served;
      if (tries < 5) await this.t.sleep(10000);
    }
    return served;
  }

  // Production runs of the main lane that are queued or going. A run that was asked for and never seen can
  // appear late; one that is going when the door is asked means production is about to change under the queue.
  async productionBusy(lane = this.lane) {
    if (lane.name !== 'main') return [];   // the lab lane's mock answers this itself: mockServing() is null while a run is going
    return this.get(`actions/workflows/${WORKFLOWS.production}/runs?event=workflow_dispatch&per_page=30`).workflow_runs.filter((run) => run.status !== 'completed').map((run) => run.id);
  }

  async continueLater(lane = this.lane) {
    this.gh(['workflow', 'run', WORKFLOWS.drain, '--repo', this.repo, ...(lane.name === 'main' ? ['--ref', 'main'] : ['--ref', this.ref, '-f', `lane=${lane.name}`])]);
  }

  async wait(ms) { await this.t.sleep(ms); }

  // The person who started this run. On a re-run GITHUB_ACTOR is still whoever started the first attempt.
  actor() { return this.env.GITHUB_TRIGGERING_ACTOR || this.env.GITHUB_ACTOR || 'unknown'; }

  // Clearing a halt or the breaker is for whoever answers for production: admin by default.
  // The lab lane has no production to answer for; its clear and its reset ask for `write` unless told otherwise.
  async requireMayClear(lane = this.lane) {
    const { variable, fallback } = lane.clearPermission;
    const needed = this.env[variable] || fallback;
    if (!ROLES.includes(needed)) throw new Error(`${variable} must be one of ${ROLES.join(', ')}`);
    const role = this.get(`collaborators/${this.actor()}/permission`).role_name || 'read';
    if (ROLES.indexOf(role) < ROLES.indexOf(needed)) throw new Error(`${this.actor()} has the ${role} role; clearing needs ${needed}`);
  }
}
