// node queue/verdict.mjs GATE_LOG: what a staging run validated, as JSON on stdout.
// The commit and tree are read back from the checkout, not taken from the request, so
// the driver can tell a green run on the wrong commit from a green run on the right one.
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { digest } from './digest.mjs';

const log = fs.readFileSync(process.argv[2], 'utf8');
const lines = [...log.matchAll(/^gate: (PASS|FAIL at (\S+))/gm)];
const last = lines.at(-1);
const git = (...args) => spawnSync('git', args, { encoding: 'utf8' }).stdout.trim();
const passed = Boolean(last) && last[1] === 'PASS';
const out = process.env.OUT || 'dist';
console.log(JSON.stringify({
  sha: git('rev-parse', 'HEAD'),
  tree: git('rev-parse', 'HEAD^{tree}'),
  verdict: passed ? 'PASS' : 'FAIL',
  // The stage is whatever the gate named; this file knows no list of stages.
  stage: passed ? null : last ? last[2] : 'no-verdict',
  digest: passed && fs.existsSync(out) ? digest(out) : null,
}, null, 2));
