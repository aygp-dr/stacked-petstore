// GitHub, under the real adapter. queue/forge-github.mjs does everything outside its own process
// through a transport (its `gh` calls, the fetch of version.json, its sleeps, the risk rule's
// process). This is a transport that answers from the stand-in estate of queue/forge-fake.mjs, in
// GitHub's own terms: JSON in the shapes the REST API returns, and failures as `gh` reports them
// ("gh: Bad Gateway (HTTP 502)", exit 1). Nothing here knows what the driver wants to hear.
//
// So a planted failure (FakeForge.plant) is planted once, below both ways in, and the fault cases
// run against the adapter itself: its retries, what it swallows, how it reads a run. What is not
// answered here is refused loudly, so a call the adapter starts making shows up as a failed case.
//
// Time is the stub's own: a sleep returns at once and moves a clock forward, so a wait of forty
// minutes for a run that never finishes takes none.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Http } from './forge-fake.mjs';
import { WORKFLOWS } from './names.mjs';
import { LANES } from './lanes.mjs';

const REPO = 'o/r';
export const DRAIN_RUN = '777';   // the id the test lab gives the driver's own run
const WORDS = { 403: 'Resource not accessible by integration', 404: 'Not Found', 422: 'Unprocessable Entity', 502: 'Bad Gateway', 503: 'Service Unavailable' };

export class GitHubStub {
  constructor(world, cwd) {
    this.world = world;
    this.cwd = cwd;
    this.slept = 0;
    this.began = Date.now();
    this.asked = [];   // every `gh` call, as its words
    this.injected = [];
    this.fetched = 0;  // how many times version.json was asked for
  }

  // For a test of the adapter alone: the next `times` calls whose words match are answered with this status
  // instead (124: no answer in time). `applied`: GitHub did what was asked, and the answer is the failure.
  inject(match, { status = 502, times = 1, words = '', applied = false } = {}) { this.injected.push({ match, status, times, words, applied }); }

  // ---- the transport

  gh(args, { input } = {}) {
    const said = args.join(' ');
    this.asked.push(said);
    const planted = this.injected.find((each) => each.times > 0 && each.match.test(said));
    if (planted) {
      planted.times--;
      if (planted.applied) this.answer(args, input);
      if (planted.status === 124) return { status: 124, stdout: '', stderr: planted.words || `gh ${args[0]}: no answer in 120 seconds (timeout)` };
      const words = planted.words || WORDS[planted.status] || 'error';
      // status 0: words with no status in them, as `gh` prints when nothing answered at all.
      if (planted.status === 0) return { status: 1, stdout: '', stderr: words };
      return { status: 1, stdout: '', stderr: args[0] === 'workflow' ? `could not create workflow dispatch event: HTTP ${planted.status}: ${words}` : `gh: ${words} (HTTP ${planted.status})` };
    }
    try {
      const out = this.answer(args, input);
      return { status: 0, stdout: typeof out === 'string' ? out : JSON.stringify(out), stderr: '' };
    } catch (error) {
      if (!(error instanceof Http)) throw error;
      const words = args[0] === 'workflow' ? `could not create workflow dispatch event: ${error.status ? `HTTP ${error.status}: ` : ''}${error.words}` : error.said();
      return { status: 1, stdout: '', stderr: words };
    }
  }

  async getJson(url) {
    if (!String(url).includes('version.json')) throw new Error(`github stub: no answer for ${url}`);
    this.fetched++;
    try { return this.world.rawServing(LANES.main); } catch (error) {
      if (error instanceof Http) throw new TypeError('fetch failed');
      throw error;
    }
  }

  async sleep(ms) { this.slept += ms; }

  pause(seconds) { this.slept += seconds * 1000; }

  now() { return this.began + this.slept; }

  risk(number, raise) { return this.world.rawRisk(number, raise); }

  git(args) { return spawnSync('git', args, { cwd: this.cwd, encoding: 'utf8' }).stdout.trim(); }

  // ---- what GitHub answers

  answer(args, input) {
    const world = this.world;
    if (args[0] === 'workflow' && args[1] === 'run') return this.dispatch(args);
    // Cancelling here is at once and always works. On GitHub it is a request: the run stops some time later, or not.
    if (args[0] === 'run' && args[1] === 'cancel') { const run = world.records.get(args[2]); if (run) Object.assign(run.record, { status: 'completed', conclusion: 'cancelled' }); return ''; }
    if (args[0] === 'run' && args[1] === 'download') {
      const run = world.records.get(args[2]);
      const name = args[args.indexOf('-n') + 1];
      const dir = args[args.indexOf('-D') + 1];
      if (!run || run.artifacts[name] === undefined) throw new Http(404, 'no artifact matches any of the names or patterns provided');
      // A report is a file: an empty one, or one that is not JSON, is written as it is.
      fs.writeFileSync(path.join(dir, `${name}.json`), typeof run.artifacts[name] === 'string' ? run.artifacts[name] : JSON.stringify(run.artifacts[name]));
      return '';
    }
    if (args[0] !== 'api') throw new Error(`github stub: no answer for gh ${args.join(' ')}`);
    if (args[1] === 'graphql') {
      world.rawApi('openHeads');
      const nodes = [...world.prs.values()].filter((pr) => world.state(pr.number) === 'open').map((pr) => ({
        number: pr.number, headRefOid: pr.head, headRefName: pr.ref, baseRefName: pr.base, isCrossRepository: false,
        timelineItems: { nodes: pr.replaced.map((oid) => ({ beforeCommit: { oid } })) },
      }));
      return [{ data: { repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } } }];
    }
    const method = args.includes('-X') ? args[args.indexOf('-X') + 1] : 'GET';
    const paged = args.includes('--slurp');
    const full = args.find((word) => word.startsWith(`repos/${REPO}/`));
    if (!full) throw new Error(`github stub: no answer for gh ${args.join(' ')}`);
    const route = full.slice(`repos/${REPO}/`.length);
    const [where, query = ''] = route.split('?');
    const parts = where.split('/');
    const body = input ? JSON.parse(input) : null;
    const page = (items) => (paged ? [items] : items);
    const number = Number(parts[1]);

    if (parts[0] === 'issues' && parts.length === 1) {
      world.rawApi('queued');
      const label = decodeURIComponent((query.match(/labels=([^&]+)/) || [])[1] || '');
      return page([...world.prs.values()].filter((pr) => world.state(pr.number) === 'open' && pr.labels.includes(label)).map((pr) => ({ number: pr.number, pull_request: {} })));
    }
    if (parts[0] === 'pulls' && parts.length === 2) {
      world.rawApi('pr');
      const pr = world.prs.get(number);
      if (!pr) throw new Http(404, 'Not Found');
      const state = world.state(number);
      return { number, title: pr.title, head: { sha: pr.head }, base: { ref: pr.base }, draft: pr.draft, labels: pr.labels.map((name) => ({ name })), state: state === 'open' ? 'open' : 'closed', merged: state === 'merged', created_at: this.at(pr) };
    }
    if (parts[0] === 'issues' && parts[2] === 'events') return page([{ event: 'labeled', label: { name: 'queue' }, created_at: this.at(world.prs.get(number)) }]);
    if (parts[0] === 'issues' && parts[2] === 'labels') {
      if (method === 'DELETE') { world.rawLabel(number, { remove: [decodeURIComponent(parts[3])] }); return ''; }
      world.rawLabel(number, { add: body.labels });
      return [];
    }
    if (parts[0] === 'issues' && parts[2] === 'comments') {
      if (method === 'POST') { world.rawComment(number, body.body, (body.body.match(/<!-- queue:(.*?) -->/) || [])[1] || ''); return {}; }
      return page(world.rawCommentKeys(number).map((key) => ({ body: key ? `<!-- queue:${key} -->` : '' })));
    }
    if (parts[0] === 'commits' && parts[2] === 'check-runs') return page([{ check_runs: world.rawCheckRuns(parts[1]) }]);
    if (parts[0] === 'commits' && parts[2] === 'statuses') {
      world.rawApi('statuses');
      // A status links to the run that set it, and nothing else says who did: the adapter follows the link.
      const own = world.calls.status.filter((call) => call.sha === parts[1]).map((call) => ({ context: call.context, state: call.state, creator: { login: 'github-actions[bot]' }, target_url: call.target || '' }));
      const others = world.planted.filter((status) => status.sha === parts[1]).map((status) => ({ context: status.context, state: status.state, creator: { login: status.by }, target_url: '' }));
      return page([...own, ...others]);
    }
    if (parts[0] === 'statuses' && method === 'POST') { world.rawApi('setStatus'); world.status(parts[1], body.context, body.state, body.target_url || ''); return {}; }
    if (parts[0] === 'actions' && parts[1] === 'workflows' && parts[3] === 'runs') {
      const file = `.github/workflows/${parts[2]}`;
      return { workflow_runs: [...world.records.values()].filter((run) => run.record.path === file && !run.hidden).map((run) => run.record).reverse() };
    }
    if (parts[0] === 'actions' && parts[1] === 'runs' && parts.length === 3) {
      // The run of the drain itself: what the queue's own statuses link to.
      if (parts[2] === DRAIN_RUN) return { id: Number(DRAIN_RUN), path: `.github/workflows/${WORKFLOWS.drain}`, head_branch: 'main', event: 'workflow_dispatch', status: 'in_progress', conclusion: null };
      const run = world.records.get(parts[2]);
      if (!run) throw new Http(404, 'Not Found');
      return run.record;
    }
    if (parts[0] === 'actions' && parts[1] === 'runs' && parts.at(-1) === 'jobs') return { jobs: world.records.get(parts[2])?.jobs || [] };
    if (parts[0] === 'git' && parts[1] === 'ref') {
      const sha = spawnSync('git', ['-C', world.origin, 'rev-parse', '-q', '--verify', `refs/${parts.slice(2).join('/')}^{commit}`], { encoding: 'utf8' }).stdout.trim();
      if (!sha) throw new Http(404, 'Not Found');
      return { object: { sha } };
    }
    throw new Error(`github stub: no answer for gh ${args.join(' ')}`);
  }

  // When `queue` was last added, as a time. The estate keeps an order (1, 2, 3...); a test may give a time.
  at(pr) { return new Date(pr.queuedAt || this.began - 1000 + pr.labeledAt).toISOString(); }

  // gh workflow run FILE --repo R --ref REF -f key=value ...
  dispatch(args) {
    const file = args[2];
    const ref = args[args.indexOf('--ref') + 1];
    const inputs = Object.fromEntries(args.flatMap((word, at) => (word === '-f' ? [args[at + 1].split(/=(.*)/s).slice(0, 2)] : [])));
    if (file === WORKFLOWS.staging) {
      const lane = Object.values(LANES).filter((each) => `refs/heads/${ref}`.startsWith(each.refs.groupPrefix)).sort((a, b) => b.refs.groupPrefix.length - a.refs.groupPrefix.length)[0] || this.world.lane;
      this.world.rawStaging({ ref: `refs/heads/${ref}`, lane, nonce: inputs.nonce });
      return '';
    }
    if (file === WORKFLOWS.production || file === WORKFLOWS.labProduction) {
      const lane = file === WORKFLOWS.production ? LANES.main : LANES.lab;
      this.world.rawProduction({ sha: inputs.sha, mode: inputs.mode, run: inputs.artifact_run || null, attempt: inputs.artifact_attempt ? Number(inputs.artifact_attempt) : null, digest: inputs.digest || null, lane, nonce: inputs.nonce });
      return '';
    }
    if (file === WORKFLOWS.drain) { this.world.continued = true; return ''; }
    throw new Http(404, `workflow ${file} not found on the default branch`);
  }
}
