// Git plumbing for the queue driver. Everything is done on objects and refs:
// the driver never checks a tree out, so it can run inside any clone, including
// the one that holds its own source.
import { spawnSync } from 'node:child_process';
import { LANES, owns } from './lanes.mjs';

// The main lane's refs, under the names they have always had here. A lane's own are in queue/lanes.mjs.
export const REFS = {
  main: LANES.main.refs.branch,
  production: LANES.main.refs.production,
  log: LANES.main.refs.log,
  halt: LANES.main.refs.halt,
  groupPrefix: LANES.main.refs.groupPrefix,
};
export const ZERO = '0000000000000000000000000000000000000000';
const seen = (name) => `refs/seen/${name.slice('refs/'.length)}`;

const IDENTITY = {
  GIT_AUTHOR_NAME: 'petstore-queue',
  GIT_AUTHOR_EMAIL: 'petstore-queue@users.noreply.github.com',
  GIT_COMMITTER_NAME: 'petstore-queue',
  GIT_COMMITTER_EMAIL: 'petstore-queue@users.noreply.github.com',
};

// The remote could not be reached. For a read, asking again is safe. For a push the words do not say whether
// the request had been sent (a reset or a timeout can come after it), so push() reads the refs before it decides. Seen 2026-12-18 from GitHub's own runners ("Failed to connect to github.com port
// 443 after 14 ms") and it failed two runs of the driver. A refusal is an answer and never matches.
export const unreachable = (stderr) => /Failed to connect to |Could not resolve host|Couldn't connect to server|Connection reset by peer|Connection timed out|Operation timed out|The requested URL returned error: 50[0234]/.test(stderr || '');
// Cut off part way: the remote may or may not have acted. Safe to repeat for a read only.
export const interrupted = (stderr) => /RPC failed|unexpected disconnect|remote end hung up unexpectedly|early EOF/.test(stderr || '');
const NETWORK = new Set(['fetch', 'ls-remote', 'push']);
const TALK_MS = 600000;
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export class Git {
  // dir: a clone whose `origin` is the repository the queue serves. lane: the one queue this
  // object reads and writes for; a push to a ref outside it is refused before anything is sent.
  constructor(dir, env = process.env, lane = LANES.main) { this.dir = dir; this.env = { ...env, ...IDENTITY }; this.lane = lane; }

  // run(args, { input, ok }): ok lists the exit codes that are answers, not errors.
  run(args, { input, ok = [0] } = {}) {
    for (let attempt = 1; ; attempt++) {
      // A command that talks to the remote is given ten minutes; one that does not answer by then is killed.
      const result = spawnSync('git', args, { cwd: this.dir, env: this.env, input, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...(NETWORK.has(args[0]) ? { timeout: TALK_MS } : {}) });
      if (result.error?.code === 'ETIMEDOUT') throw Object.assign(new Error(`git ${args[0]}: no answer from the remote in ${TALK_MS / 60000} minutes`), { remote: true });
      if (result.error) throw result.error;
      const again = result.status !== 0 && NETWORK.has(args[0]) && attempt < 4
        && (unreachable(result.stderr) || (args[0] !== 'push' && interrupted(result.stderr)));
      if (again) {
        console.error(`queue: git ${args[0]} could not reach the remote (attempt ${attempt} of 4); trying again`);
        pause((Number(this.env.QUEUE_NETWORK_PAUSE_MS) || 5000) * attempt);
        continue;
      }
      // `remote`: the command that failed was talking to the remote. The driver reads that (fresh()): for such
      // a command, a failure it does not know for an answer is the platform's, whatever its words.
      if (!ok.includes(result.status)) throw Object.assign(new Error(`git ${args.join(' ')}: exit ${result.status}\n${result.stderr}`), NETWORK.has(args[0]) ? { remote: true } : {});
      return { status: result.status, out: result.stdout.trim(), err: result.stderr.trim() };
    }
  }

  out(args, options) { return this.run(args, options).out; }

  // The copy of a remote ref taken by the last sync(), or null. Copies live under
  // refs/seen/ so that fetching never touches a branch that is checked out.
  ref(name) { if (!this.seen) this.sync(); return this.seen.get(name) || null; }

  tree(commit) { return this.out(['rev-parse', `${commit}^{tree}`]); }

  // 128: one of the commits is not in this clone, so it cannot be an ancestor of anything fetched.
  isAncestor(older, newer) { return this.run(['merge-base', '--is-ancestor', older, newer], { ok: [0, 1, 128] }).status === 0; }

  // The commits `head` has and none of `bases` has. null: one of them is not in this clone, so it cannot be said.
  beyond(bases, head) {
    const listed = this.run(['rev-list', head, ...bases.map((base) => `^${base}`)], { ok: [0, 128] });
    return listed.status === 0 ? new Set(listed.out.split('\n').filter(Boolean)) : null;
  }

  // What the remote holds right now, without touching local refs.
  remote(name) { const line = this.out(['ls-remote', 'origin', name]).split('\n').find((l) => l.endsWith(`\t${name}`)); return line ? line.split('\t')[0] : null; }

  remoteGroupRefs() { return this.out(['ls-remote', 'origin', `${this.lane.refs.groupPrefix}*`]).split('\n').filter(Boolean).map((l) => l.split('\t')[1]); }

  // Copy the lane's branch, its production tag and the queue's own refs from the remote. A ref
  // deleted there is deleted here too, which is how a cleared halt is seen.
  sync() {
    const wanted = this.lane.fetch;
    const specs = wanted.map((name) => `+${name}:${seen(name)}`);
    const fetched = this.run(['fetch', '-q', '--prune', '--no-tags', 'origin', ...specs], { ok: [0, 1, 128] });
    if (fetched.status !== 0) {
      // A named ref that does not exist yet (the production tag, before the first deploy) fails the whole fetch.
      const there = this.out(['ls-remote', 'origin', ...wanted]).split('\n').filter(Boolean).map((line) => line.split('\t')[1]).filter((name) => !name.endsWith('^{}'));
      if (there.length) this.run(['fetch', '-q', '--no-tags', 'origin', ...there.map((name) => `+${name}:${seen(name)}`)]);
      // Only this lane's copies are dropped: another lane's, in the same clone, are not this fetch's to judge.
      const mine = (name) => wanted.some((pattern) => (pattern.endsWith('/*') ? name.startsWith(pattern.slice(0, -1)) : name === pattern));
      for (const local of this.out(['for-each-ref', '--format=%(refname)', 'refs/seen/']).split('\n').filter(Boolean)) {
        const name = `refs/${local.slice('refs/seen/'.length)}`;
        if (mine(name) && !there.includes(name)) this.run(['update-ref', '-d', local]);
      }
    }
    this.seen = new Map(this.out(['for-each-ref', '--format=%(objectname) %(refname)', 'refs/seen/']).split('\n').filter(Boolean)
      .map((line) => line.split(' ')).map(([sha, local]) => [`refs/${local.slice('refs/seen/'.length)}`, sha]));
  }

  // Fetch one pull request head by the ref the forge names; returns the commit fetched.
  fetchHead(remoteRef) { this.run(['fetch', '-q', '--no-tags', 'origin', remoteRef]); return this.out(['rev-parse', 'FETCH_HEAD^{commit}']); }

  // Fetch several heads in one call. A ref that is gone from the remote fails the whole call, so each is then
  // asked for alone; one that still cannot be had is simply not here, and beyond() says so.
  fetchHeads(remoteRefs) {
    if (!remoteRefs.length) return;
    if (this.run(['fetch', '-q', '--no-tags', 'origin', ...remoteRefs], { ok: [0, 1, 128] }).status === 0) return;
    for (const remoteRef of remoteRefs) this.run(['fetch', '-q', '--no-tags', 'origin', remoteRef], { ok: [0, 1, 128] });
  }

  // Three-way merge of `theirs` into `ours` without a working tree. Renames are
  // not followed: a rename counts as deleting the old path and adding the new one,
  // so an edit of the old path conflicts instead of being moved by a heuristic.
  mergeTree(ours, theirs, { renames = false } = {}) {
    const args = ['merge-tree', '--write-tree', '--name-only', '--no-messages', ...(renames ? [] : ['-X', 'no-renames']), ours, theirs];
    const r = this.run(args, { ok: [0, 1] });
    const [tree, ...paths] = r.out.split('\n');
    return r.status === 0 ? { tree, conflicts: [] } : { tree: null, conflicts: [...new Set(paths.filter(Boolean))].sort() };
  }

  commitTree(tree, parents, message) { return this.out(['commit-tree', tree, ...parents.flatMap((p) => ['-p', p]), '-F', '-'], { input: message }); }

  // The files of a commit under a prefix, and what one of them holds. null: it could not be read.
  files(commit, prefix = '') { return this.out(['ls-tree', '-r', '--name-only', commit]).split('\n').filter((name) => name && name.startsWith(prefix)); }

  show(commit, file) { const shown = this.run(['show', `${commit}:${file}`], { ok: [0, 128] }); return shown.status === 0 ? shown.out : null; }

  emptyTree() { this.empty ||= this.out(['mktree'], { input: '' }); return this.empty; }

  // Paths that differ. Default: what `head` changed since it left `base` (three dots). direct: the two trees themselves.
  changedPaths(base, head, { direct = false } = {}) {
    return this.out(['diff', '--no-renames', '--name-only', ...(direct ? [base, head] : [`${base}...${head}`])]).split('\n').filter(Boolean);
  }

  // push(updates, { atomic }): updates are { ref, to, expect }. `to: null` deletes.
  // `expect` is a lease: the remote ref must still hold that commit (ZERO: must not exist).
  // Returns { ok, text }; a refusal is an answer, not an exception.
  push(updates, { atomic = false } = {}) {
    // A lane writes its own refs and nothing else. This is not the remote's answer: it is a bug, so it throws.
    const foreign = updates.filter((u) => !owns(this.lane, u.ref));
    if (foreign.length) throw new Error(`the ${this.lane.name} lane may not write ${foreign.map((u) => u.ref).join(', ')}: nothing was pushed`);
    const args = ['push', '--porcelain', ...(atomic ? ['--atomic'] : [])];
    for (const u of updates) if (u.expect !== undefined) args.push(`--force-with-lease=${u.ref}:${u.expect === ZERO ? '' : u.expect}`);
    args.push('origin', ...updates.map((u) => `${u.to || ''}:${u.ref}`));
    // A push that was not answered: the words cannot say whether the remote got it (a connection that is reset
    // or times out may do so after the request was sent). So the refs are READ before anything is decided:
    //   they hold what was pushed          it arrived; the answer was lost. Reported as done.
    //   they do not, or cannot be read     if the words say the remote could not be reached, the same push is
    //                                      sent again, four times in all: each ref goes with its lease, so a
    //                                      push that half arrived is refused, not repeated.
    // A refusal is an answer and is never sent again.
    let result;
    let arrived = false;
    for (let attempt = 1; ; attempt++) {
      result = spawnSync('git', args, { cwd: this.dir, env: this.env, encoding: 'utf8', timeout: TALK_MS });
      if (result.error?.code === 'ETIMEDOUT') result = { status: 124, stdout: '', stderr: `git push: no answer from the remote in ${TALK_MS / 60000} minutes` };
      else if (result.error) throw result.error;
      if (result.status === 0) break;
      const silent = unreachable(result.stderr) || interrupted(result.stderr) || result.status === 124;
      if (!silent) break;
      let held = null;
      try { held = new Map(this.out(['ls-remote', 'origin', ...updates.map((u) => u.ref)]).split('\n').filter(Boolean).map((line) => line.split('\t').reverse())); } catch { held = null; }
      if (held && updates.every((u) => (held.get(u.ref) || null) === (u.to || null))) { arrived = true; break; }
      if (attempt === 4 || !unreachable(result.stderr)) break;
      console.error(`queue: git push was not answered and the remote does not hold it (attempt ${attempt} of 4); sending it again`);
      pause((Number(this.env.QUEUE_NETWORK_PAUSE_MS) || 5000) * attempt);
    }
    const ok = result.status === 0 || arrived;
    // What was just pushed is what the remote holds: keep the copies in step without another fetch.
    const tracked = updates.filter((u) => u.ref === this.lane.refs.branch || u.ref === this.lane.refs.production || u.ref.startsWith('refs/queue/'));
    if (ok && tracked.length) {
      this.run(['update-ref', '--stdin'], { input: tracked.map((u) => (u.to ? `update ${seen(u.ref)} ${u.to}` : `delete ${seen(u.ref)}`)).join('\n') + '\n' });
      if (this.seen) for (const u of tracked) { if (u.to) this.seen.set(u.ref, u.to); else this.seen.delete(u.ref); }
    }
    return { ok, text: `${result.stdout}\n${result.stderr}`.trim() };
  }
}
