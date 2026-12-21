// A scratch estate for the local tests: a bare repository standing in for GitHub, an
// author's clone, the driver's clone, and the fake forge. Everything lives under one
// directory, which must be outside any git checkout.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Git, REFS } from './git.mjs';
import { Driver, config } from './driver.mjs';
import { FakeForge, readRef } from './forge-fake.mjs';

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
  constructor(work, name, { fault = '' } = {}) {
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
    this.author(['push', '-q', 'origin', 'HEAD:refs/heads/main', 'HEAD:refs/tags/production'], { FAKE_ADMIN_BYPASS: '1' });
    this.sh(this.root, ['clone', '-q', this.origin, 'driver']);
    this.forge = new FakeForge(this.origin);
    this.forge.production.serving = this.main();
    this.seenRecords = [];
  }

  // The owner's first act on a new estate: tell the queue that main, as deployed, is its baseline.
  async ready() { await this.driver({ fault: '' }).clear('test estate: main is deployed and verified', 'owner'); return this; }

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

  main() { return this.ref(REFS.main); }

  tag() { return this.ref(REFS.production); }

  tree(commit) { return this.remote(['rev-parse', `${commit}^{tree}`]); }

  has(commit, file) { return this.remote(['ls-tree', '-r', '--name-only', commit]).split('\n').includes(file); }

  read(commit, file) { return this.remote(['show', `${commit}:${file}`]); }

  // A branch with one commit, from main as it is now (or from `from`), pushed as its author would.
  change(ref, files, { from, message } = {}) {
    this.author(['fetch', '-q', 'origin', '+refs/heads/main:refs/remotes/origin/main']);
    this.author(['checkout', '-q', '-B', ref, from || 'origin/main']);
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

  // The author merges main into the branch, resolving every conflict with `files`.
  mergeMain(ref, files) {
    this.author(['fetch', '-q', 'origin', '+refs/heads/*:refs/remotes/origin/*']);
    this.author(['checkout', '-q', '-B', ref, `origin/${ref}`]);
    spawnSync('git', ['merge', '-q', '--no-edit', 'origin/main'], { cwd: this.authorDir, env: GIT_ENV });
    this.write(files);
    this.author(['add', '-A']);
    this.author(['commit', '-q', '--allow-empty', '-m', `${ref}: merge main`]);
    this.author(['push', '-q', 'origin', `HEAD:refs/heads/${ref}`]);
  }

  // Open a pull request: a branch with one change, labelled `queue`, checks green, approved.
  pr(title, files, options = {}) {
    const number = ++this.numbers;
    const ref = options.ref || `change-${number}`;
    this.change(ref, files, { from: options.from, message: title });
    this.forge.open({ number, title, ref, ...options });
    return number;
  }

  // Something other than the queue moves main: the owner's bypass, or a mistake.
  outside(files, message = 'outside: not through the queue') {
    this.change('outside', files, { message });
    this.author(['push', '-q', 'origin', 'HEAD:refs/heads/main'], { FAKE_ADMIN_BYPASS: '1' });
    this.author(['push', '-q', 'origin', ':refs/heads/outside']);
    return this.main();
  }

  driver({ env = {}, hooks = {}, fault } = {}) {
    return new Driver({
      git: new Git(this.driverDir, GIT_ENV), forge: this.forge, cfg: config({ ...LAB_CHECKS, ...env }), hooks,
      fault: fault === undefined ? this.fault : fault, say: (line) => this.lines.push(line),
    });
  }

  // One run of the driver, as one run of the workflow would be: a new process, nothing remembered.
  drive(options) { return this.driver(options).run(); }

  // The log as the remote holds it, read without a driver.
  records() {
    const tip = this.ref(REFS.log);
    if (!tip) return [];
    if (this.logAt?.tip !== tip) this.logAt = { tip, records: this.remote(['log', '--reverse', '--format=%B%x01', tip]).split('\x01').map((body) => body.trim()).filter(Boolean).map((body) => JSON.parse(body.slice(body.indexOf('\n\n') + 2))) };
    return this.logAt.records;
  }

  kinds() { return this.records().map((r) => (r.reason && !['adopt', 'clear', 'breaker-clear'].includes(r.kind) ? `${r.kind}:${r.reason}` : r.kind)); }

  groupRefs() { return this.remote(['for-each-ref', '--format=%(refname)', 'refs/heads/queue/']).split('\n').filter(Boolean); }

  labels(number) { return this.forge.prs.get(number).labels; }

  comments(number) { return this.forge.prs.get(number).comments.join('\n---\n'); }

  validations() { return this.forge.calls.validate.map((call) => call.prs.join('+')); }

  deploys() { return this.forge.calls.deploy.map((call) => `${call.mode}:${call.ok ? 'ok' : 'fail'}`); }
}
