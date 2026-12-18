// Proves the gate can fail, at the right place: for each planted fault, the first
// failing stage must be the one that should catch it. No fault must pass.
// A gate that misses its fault makes this fail, and its passes elsewhere mean nothing.
import { spawnSync } from 'node:child_process';
import { FAULTS } from './faults.mjs';

const cases = [
  { fault: 'none', deploy: false, expect: 'PASS' },
  ...Object.entries(FAULTS).filter(([name]) => name !== 'wrong-sha').map(([fault, f]) => ({ fault, deploy: false, expect: f.caughtBy })),
  { fault: 'wrong-sha', deploy: false, expect: 'PASS', why: 'a PR build serves its own sha; only production can be wrong' },
  { fault: 'wrong-sha', deploy: true, expect: 'smoke' },
];
const only = process.argv[2];
let bad = 0;
for (const [i, c] of cases.entries()) {
  if (only && c.fault !== only) continue;
  const env = { ...process.env, FAULT: c.fault, OUT: `.selftest/${c.fault}${c.deploy ? '-deploy' : ''}`, PORT: String(Number(process.env.SELFTEST_PORT_BASE || 4180) + i), BUILD_SHA: 'selftest', DEPLOY: c.deploy ? '1' : '' };
  const out = spawnSync('node', ['gate.mjs'], { env, encoding: 'utf8' });
  const last = (out.stdout.match(/gate: (PASS|FAIL at (\S+))/) || [])[0] || '(no verdict)';
  const got = last.startsWith('gate: PASS') ? 'PASS' : (last.match(/FAIL at (\S+)/) || [])[1] || last;
  const ok = got === c.expect;
  if (!ok) bad++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${c.fault}${c.deploy ? ' (deploy build)' : ''}: expected ${c.expect}, got ${got}`);
  if (!ok) console.log(out.stdout.slice(-2000), out.stderr.slice(-2000));
}
console.log(bad ? `selftest: ${bad} case(s) wrong` : 'selftest: every fault caught where it should be');
process.exit(bad ? 1 : 0);
