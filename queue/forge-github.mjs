// GitHub, as the queue driver uses it: `gh` with the workflow token, nothing else.
// The driver never takes anything from the event that started it; every fact is read
// here, from the API, at the moment it is needed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { LABEL } from './driver.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const ROLES = ['read', 'triage', 'write', 'maintain', 'admin'];

export class GitHubForge {
  constructor(env = process.env) {
    this.env = env;
    this.repo = env.GITHUB_REPOSITORY || spawnSync('gh', ['repo', 'view', '--json', 'nameWithOwner', '-q', '.nameWithOwner'], { encoding: 'utf8' }).stdout.trim();
    if (!this.repo) throw new Error('GITHUB_REPOSITORY is not set, and `gh repo view` could not name the repository');
    const [owner, name] = this.repo.split('/');
    this.url = env.PRODUCTION_URL || `https://${owner}.github.io/${name}/`;
    this.runUrl = env.GITHUB_RUN_ID ? `${env.GITHUB_SERVER_URL || 'https://github.com'}/${this.repo}/actions/runs/${env.GITHUB_RUN_ID}` : undefined;
  }

  gh(args, { ok = [0], input } = {}) {
    const result = spawnSync('gh', args, { env: this.env, input, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (result.error) throw result.error;
    if (!ok.includes(result.status)) throw new Error(`gh ${args.join(' ')}: exit ${result.status}\n${result.stderr}`);
    return { status: result.status, out: result.stdout.trim(), err: result.stderr.trim() };
  }

  get(route) { return JSON.parse(this.gh(['api', `repos/${this.repo}/${route}`]).out); }

  pages(route) { return JSON.parse(this.gh(['api', '--paginate', '--slurp', `repos/${this.repo}/${route}`]).out || '[]').flat(); }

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
    const state = (run) => (run.status !== 'completed' ? 'pending' : ['success', 'skipped', 'neutral'].includes(run.conclusion) ? 'success' : 'failure');
    return Object.fromEntries([...latest].map(([name, run]) => [name, state(run)]));
  }

  // The risk rule, run from this checkout, which is main: how many people must approve
  // this head, and have they. Exit 0 yes, 1 no, anything else "cannot tell", which refuses.
  async risk(number, { raise = 0 } = {}) {
    if (!fs.existsSync('gates/risk.mjs')) throw new Error('gates/risk.mjs is not on main: the queue cannot run the risk rule, so it admits nothing');
    const result = spawnSync('node', ['gates/risk.mjs', '--pr', String(number), '--repo', this.repo, '--raise', String(raise)], { env: { ...this.env, GITHUB_STEP_SUMMARY: '' }, encoding: 'utf8' });
    if (result.status === 0) return { ok: true, text: result.stdout.trim() };
    if (result.status === 1) return { ok: false, text: result.stdout.trim() };
    return { ok: false, text: `risk: could not be computed (exit ${result.status}), so the answer is no\n${result.stderr.trim()}`.trim() };
  }

  async label(number, { add = [], remove = [] }) {
    for (const name of remove) this.gh(['api', '-X', 'DELETE', `repos/${this.repo}/issues/${number}/labels/${encodeURIComponent(name)}`], { ok: [0, 1] });
    if (add.length) this.post(`issues/${number}/labels`, { labels: add });
  }

  async comment(number, body) { this.post(`issues/${number}/comments`, { body: this.runUrl ? `${body}\n\n<sub>[queue run](${this.runUrl})</sub>` : body }); }

  async setStatus(sha, context, state, description) {
    this.post(`statuses/${sha}`, { state, context, description: description.slice(0, 140), ...(this.runUrl ? { target_url: this.runUrl } : {}) });
  }

  // ---- runs of the two workflows the queue starts

  // Start a workflow and wait for it. The run is found by a nonce in its name, so two
  // runs on the same commit (a retry) are never confused.
  async runWorkflow(file, ref, inputs, { minutes }) {
    const nonce = crypto.randomUUID().slice(0, 8);
    this.gh(['workflow', 'run', file, '--repo', this.repo, '--ref', ref, ...Object.entries({ ...inputs, nonce }).filter(([, value]) => value !== null && value !== undefined && value !== '').flatMap(([key, value]) => ['-f', `${key}=${value}`])]);
    let run = null;
    for (let tries = 0; tries < 36 && !run; tries++) {
      await sleep(5000);
      run = this.get(`actions/workflows/${file}/runs?event=workflow_dispatch&per_page=30`).workflow_runs.find((candidate) => (candidate.display_title || candidate.name || '').includes(nonce)) || null;
    }
    if (!run) return { id: null, conclusion: 'not-started' };
    const deadline = Date.now() + minutes * 60000;
    while (run.status !== 'completed') {
      if (Date.now() > deadline) { this.gh(['run', 'cancel', String(run.id), '--repo', this.repo], { ok: [0, 1] }); return { id: run.id, conclusion: 'timed-out' }; }
      await sleep(15000);
      run = this.get(`actions/runs/${run.id}`);
    }
    return { id: run.id, conclusion: run.conclusion };
  }

  // staging.yml on the group ref: the gate (and the gate's selftest) on exactly that commit.
  // The run reports what it checked out and the digest of what it built; the driver compares.
  async validate({ ref, sha }) {
    const run = await this.runWorkflow('staging.yml', ref.replace(/^refs\/heads\//, ''), {}, { minutes: 40 });
    if (!run.id) return { ok: false, stage: 'staging-not-started', run: null };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verdict-'));
    const downloaded = this.gh(['run', 'download', String(run.id), '--repo', this.repo, '-n', 'verdict', '-D', dir], { ok: [0, 1] });
    const verdict = downloaded.status === 0 && fs.existsSync(path.join(dir, 'verdict.json')) ? JSON.parse(fs.readFileSync(path.join(dir, 'verdict.json'), 'utf8')) : null;
    fs.rmSync(dir, { recursive: true, force: true });
    // No verdict: the run ended before the gate could say anything (install failed, or it ran out of time).
    if (!verdict) return { ok: false, stage: run.conclusion === 'timed-out' ? 'staging-timeout' : 'setup', run: run.id };
    if (verdict.verdict !== 'PASS') return { ok: false, stage: verdict.stage || 'unknown', run: run.id };
    if (run.conclusion !== 'success') return { ok: false, stage: 'selftest', run: run.id };
    return { ok: true, run: run.id, digest: verdict.digest, sha: verdict.sha, tree: verdict.tree, asked: sha };
  }

  // deploy.yml: `group` takes the build that staging run made; `rollback` puts the production tag's commit back.
  async deploy({ sha, mode, run, digest }) {
    const result = await this.runWorkflow('deploy.yml', 'main', { sha, mode, artifact_run: run, digest }, { minutes: 40 });
    return { ok: result.conclusion === 'success', run: result.id };
  }

  // What the public URL serves, read a few times because the edge can lag a deploy. null: could not tell.
  async productionServing() {
    const expected = spawnSync('git', ['rev-parse', '-q', '--verify', 'refs/seen/tags/production^{commit}'], { encoding: 'utf8' }).stdout.trim();
    let served = null;
    for (let tries = 0; tries < 6; tries++) {
      try {
        const response = await fetch(new URL(`version.json?${Date.now()}`, this.url), { cache: 'no-store' });
        served = response.ok ? (await response.json()).sha || null : null;
      } catch { served = null; }
      if (served && (!expected || served === expected)) return served;
      if (tries < 5) await sleep(10000);
    }
    return served;
  }

  async continueLater() { this.gh(['workflow', 'run', 'queue.yml', '--repo', this.repo, '--ref', 'main']); }

  async wait(ms) { await sleep(ms); }

  actor() { return this.env.GITHUB_ACTOR || 'unknown'; }

  // Clearing a halt or the breaker is for whoever answers for production: admin by default.
  async requireMayClear() {
    const needed = this.env.QUEUE_CLEAR_PERMISSION || 'admin';
    if (!ROLES.includes(needed)) throw new Error(`QUEUE_CLEAR_PERMISSION must be one of ${ROLES.join(', ')}`);
    const role = this.get(`collaborators/${this.actor()}/permission`).role_name || 'read';
    if (ROLES.indexOf(role) < ROLES.indexOf(needed)) throw new Error(`${this.actor()} has the ${role} role; clearing needs ${needed}`);
  }
}
