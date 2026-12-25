// A scratch estate for the local tests: a bare repository standing in for GitHub, an
// author's clone, the driver's clone, and the fake forge. Everything lives under one
// directory, which must be outside any git checkout.
//
// The estate has every lane's branch and production tag (queue/lanes.mjs), and is about one
// of them: QUEUE_LANE, or the main lane. main(), tag(), records() and the rest speak of that
// lane, so a test case reads the same whichever lane it is run in.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Git } from './git.mjs';
import { Driver, config } from './driver.mjs';
import { LANES, laneNamed, otherLanes } from './lanes.mjs';
import { FakeForge, readRef } from './forge-fake.mjs';
import { GitHubForge } from './forge-github.mjs';
import { GitHubStub, DRAIN_RUN } from './github-stub.mjs';

// No global or system git configuration, fixed identities: the same hashes for anyone.
export const GIT_ENV = {
  ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
  GIT_AUTHOR_NAME: 'author', GIT_AUTHOR_EMAIL: 'author@example.invalid', GIT_COMMITTER_NAME: 'author', GIT_COMMITTER_EMAIL: 'author@example.invalid',
};

export function workDir() {
  const dir = process.env.WORK ? path.resolve(process.env.WORK) : fs.mkdtempSync(path.join(os.tmpdir(), 'queue-test-'));
  fs.mkdirSync(dir, { recursive: true });
  const inside = spawnSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', env: GIT_ENV });
  if (inside.status === 0) { console.error(`${dir} is inside the git checkout ${inside.stdout.trim()}: set WORK to a directory outside any repository`); process.exit(2); }
  return dir;
}

// The stand-in forge reports checks under short names of its own. Which names the queue waits
// for is configuration, and the repository's real ones (queue/names.mjs) are the driver's defaults.
const LAB_CHECKS = { REQUIRED_CHECKS: 'gate,selftest', IGNORED_CHECKS: 'queue-kick,risk' };

export class Lab {
  // adapter: what the driver is handed as its forge. `fake`: the stand-in estate itself. `github`: the real
  // adapter (queue/forge-github.mjs) with a stand-in for GitHub under it that answers from that same estate.
  constructor(work, name, { fault = '', lane = laneNamed(process.env.QUEUE_LANE), adapter = process.env.QUEUE_ADAPTER || 'fake' } = {}) {
    if (!['fake', 'github'].includes(adapter)) throw new Error(`unknown adapter: ${adapter}`);
    this.adapter = adapter;
    this.lane = lane;
    this.other = otherLanes(lane)[0];
    this.root = path.join(work, name);
    fs.rmSync(this.root, { recursive: true, force: true });
    fs.mkdirSync(this.root, { recursive: true });
    this.origin = path.join(this.root, 'origin.git');
    this.authorDir = path.join(this.root, 'author');
    this.driverDir = path.join(this.root, 'driver');
    this.fault = fault;
    this.lines = [];
    this.numbers = 0;
    this.sh(this.root, ['init', '-q', '--bare', '-b', 'main', 'origin.git']);
    this.sh(this.root, ['clone', '-q', this.origin, 'author']);
    this.write({ 'a.txt': 'one\ntwo\nthree\n', 'b.txt': 'b\n' });
    this.author(['add', '-A']);
    this.author(['commit', '-q', '-m', 'm0: base']);
    // Every lane starts on the same commit, each with its own branch and production tag.
    this.author(['push', '-q', 'origin', ...Object.values(LANES).flatMap((each) => [`HEAD:${each.refs.branch}`, `HEAD:${each.refs.production}`])], { FAKE_ADMIN_BYPASS: '1' });
    this.sh(this.root, ['clone', '-q', this.origin, 'driver']);
    this.forge = new FakeForge(this.origin, lane);
    for (const each of Object.values(LANES)) this.forge.productions[each.name].serving = this.ref(each.refs.branch);
    this.seenRecords = [];
    this.otherRefs = this.snapshot(this.other);
  }

  // The owner's first act on a new estate: tell the queue that main, as deployed, is its baseline.
  async ready() { await this.driver({ fault: '' }).clear('test estate: main is deployed and verified', 'owner'); return this; }

  // Every ref a lane owns, as the remote holds them now: to show that a run of another lane moved none.
  snapshot(lane = this.other) {
    const { branch, production, log, halt } = lane.refs;
    return { branch: this.ref(branch), production: this.ref(production), log: this.ref(log), halt: this.ref(halt), groups: this.groupRefs(lane), serving: this.forge.productions[lane.name].serving };
  }

  static async make(work, name, options) { return new Lab(work, name, options).ready(); }

  sh(cwd, args, env = {}) {
    const result = spawnSync('git', args, { cwd, env: { ...GIT_ENV, ...env }, encoding: 'utf8' });
    if (result.status !== 0) throw new Error(`git ${args.join(' ')} (in ${cwd}): ${result.stderr}`);
    return result.stdout.trim();
  }

  author(args, env) { return this.sh(this.authorDir, args, env); }

  remote(args) { return this.sh(this.origin, args); }

  write(files) {
    for (const [file, content] of Object.entries(files)) {
      const target = path.join(this.authorDir, file);
      if (content === null) { fs.rmSync(target); continue; }
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content);
    }
  }

  ref(name) { return readRef(this.origin, name); }

  // The head of the lane's branch (`main`, in the main lane), and its production tag.
  main() { return this.ref(this.lane.refs.branch); }

  tag() { return this.ref(this.lane.refs.production); }

  tree(commit) { return this.remote(['rev-parse', `${commit}^{tree}`]); }

  has(commit, file) { return this.remote(['ls-tree', '-r', '--name-only', commit]).split('\n').includes(file); }

  read(commit, file) { return this.remote(['show', `${commit}:${file}`]); }

  // A branch with one commit, from the lane's branch as it is now (or from `from`, or from
  // another lane's branch, `base`), pushed as its author would.
  change(ref, files, { from, message, base = this.lane.branch } = {}) {
    this.author(['fetch', '-q', 'origin', `+refs/heads/${base}:refs/remotes/origin/${base}`]);
    this.author(['checkout', '-q', '-B', ref, from || `origin/${base}`]);
    this.write(files);
    this.author(['add', '-A']);
    this.author(['commit', '-q', '-m', message || `${ref}: change`]);
    this.author(['push', '-q', 'origin', `HEAD:refs/heads/${ref}`]);
    return this.author(['rev-parse', 'HEAD']);
  }

  // A further commit on an existing branch: the author pushes again.
  push(ref, files, message) {
    this.author(['fetch', '-q', 'origin', '+refs/heads/*:refs/remotes/origin/*']);
    this.author(['checkout', '-q', '-B', ref, `origin/${ref}`]);
    this.write(files);
    this.author(['add', '-A']);
    this.author(['commit', '-q', '-m', message || `${ref}: another commit`]);
    this.author(['push', '-q', 'origin', `HEAD:refs/heads/${ref}`]);
    return this.author(['rev-parse', 'HEAD']);
  }

  // The author rewrites the branch's last commit and force-pushes: the old head is in the branch no longer.
  amend(ref, files) {
    this.author(['fetch', '-q', 'origin', '+refs/heads/*:refs/remotes/origin/*']);
    this.author(['checkout', '-q', '-B', ref, `origin/${ref}`]);
    this.write(files);
    this.author(['add', '-A']);
    this.author(['commit', '-q', '--amend', '--no-edit']);
    this.author(['push', '-q', '--force', 'origin', `HEAD:refs/heads/${ref}`]);
    return this.author(['rev-parse', 'HEAD']);
  }

  // The author merges main into the branch, resolving every conflict with `files`.
  mergeMain(ref, files) {
    this.author(['fetch', '-q', 'origin', '+refs/heads/*:refs/remotes/origin/*']);
    this.author(['checkout', '-q', '-B', ref, `origin/${ref}`]);
    spawnSync('git', ['merge', '-q', '--no-edit', `origin/${this.lane.branch}`], { cwd: this.authorDir, env: GIT_ENV });
    this.write(files);
    this.author(['add', '-A']);
    this.author(['commit', '-q', '--allow-empty', '-m', `${ref}: merge main`]);
    this.author(['push', '-q', 'origin', `HEAD:refs/heads/${ref}`]);
  }

  // Open a pull request: a branch with one change, labelled `queue`, checks green, approved.
  pr(title, files, options = {}) {
    const number = ++this.numbers;
    const ref = options.ref || `change-${number}`;
    this.change(ref, files, { from: options.from, message: title, base: options.base });
    this.forge.open({ number, title, ref, ...options });
    return number;
  }

  // Something other than the queue moves main: the owner's bypass, or a mistake.
  outside(files, message = 'outside: not through the queue', { lane = this.lane } = {}) {
    this.change('outside', files, { message, base: lane.branch });
    this.author(['push', '-q', 'origin', `HEAD:${lane.refs.branch}`], { FAKE_ADMIN_BYPASS: '1' });
    this.author(['push', '-q', 'origin', ':refs/heads/outside']);
    return this.ref(lane.refs.branch);
  }

  // The driver's forge: the estate, or the real adapter over a stand-in for GitHub that answers from it.
  forgeFor(lane) {
    if (this.adapter === 'fake') return this.forge;
    this.stub ||= new GitHubStub(this.forge, this.driverDir);
    return new GitHubForge({ GITHUB_REPOSITORY: 'o/r', GITHUB_REF_NAME: 'main', GITHUB_ACTOR: 'owner', GITHUB_RUN_ID: DRAIN_RUN, PRODUCTION_URL: 'https://production.invalid/' }, lane, { transport: this.stub, cwd: this.driverDir });
  }

  driver({ env = {}, hooks = {}, fault, lane = this.lane, clock } = {}) {
    return new Driver({
      // dates: a test may stop the clock git stamps commits with (GIT_AUTHOR_DATE, GIT_COMMITTER_DATE).
      git: new Git(this.driverDir, { ...GIT_ENV, ...(this.dates || {}) }, lane), forge: this.forgeFor(lane), cfg: config({ ...LAB_CHECKS, ...env }, lane), hooks, lane, clock,
      fault: fault === undefined ? this.fault : fault, say: (line) => this.lines.push(line),
    });
  }

  // One run of the driver, as one run of the workflow would be: a new process, nothing remembered.
  drive(options) { return this.driver(options).run(); }

  // The log as the remote holds it, read without a driver.
  records(lane = this.lane) {
    const tip = this.ref(lane.refs.log);
    if (!tip) return [];
    if (this.logAt?.tip !== tip) this.logAt = { tip, records: this.remote(['log', '--reverse', '--format=%B%x01', tip]).split('\x01').map((body) => body.trim()).filter(Boolean).map((body) => JSON.parse(body.slice(body.indexOf('\n\n') + 2))) };
    return this.logAt.records;
  }

  kinds() { return this.records().map((r) => (r.reason && !['adopt', 'clear', 'breaker-clear', 'reset'].includes(r.kind) ? `${r.kind}:${r.reason}` : r.kind)); }

  groupRefs(lane = this.lane) { return this.remote(['for-each-ref', '--format=%(refname)', 'refs/heads/queue/']).split('\n').filter((name) => name.startsWith(lane.refs.groupPrefix)); }

  labels(number) { return this.forge.prs.get(number).labels; }

  comments(number) { return this.forge.prs.get(number).comments.join('\n---\n'); }

  // One word a staging run: its members, or `control` for the base alone.
  validations() { return this.forge.calls.validate.map((call) => (call.control ? 'control' : call.prs.join('+'))); }

  deploys() { return this.forge.calls.deploy.map((call) => `${call.mode}:${call.ok ? 'ok' : 'fail'}`); }
}
