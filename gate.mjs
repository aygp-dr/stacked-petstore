// The PR gate: each stage in order, stop at the first failure and name it.
// node gate.mjs [--through STAGE]
import { spawn, spawnSync } from 'node:child_process';

const STAGES = ['lint-src', 'deps', 'unit', 'build', 'secrets', 'check-js', 'lint-dist', 'a11y', 'contract', 'budget', 'e2e', 'smoke'];
const through = process.argv.includes('--through') ? process.argv[process.argv.indexOf('--through') + 1] : 'smoke';
const env = { ...process.env };
const BASE = env.BASE || '/';
const PORT = env.PORT || '4173';
const run = (cmd, args) => spawnSync(cmd, args, { stdio: 'inherit', env }).status === 0;

async function smokeLocal() {
  const server = spawn('node', ['serve.mjs'], { env, stdio: 'ignore' });
  await new Promise((r) => setTimeout(r, 500));
  try { return run('node', ['smoke.mjs', `http://127.0.0.1:${PORT}${BASE}`, env.BUILD_SHA || 'dev']); } finally { server.kill(); }
}

const steps = {
  'lint-src': () => run('node', ['lint.mjs', 'src']),
  deps: () => run('node', ['gates/deps.mjs']),
  unit: () => run('node', ['--test', '--test-reporter=dot', 'test/*.test.mjs']),
  build: () => run('node', ['build.mjs']),
  secrets: () => run('node', ['gates/secrets.mjs']),
  'check-js': () => run('node', ['gates/checkjs.mjs']),
  'lint-dist': () => run('node', ['lint.mjs', 'dist']),
  a11y: () => run('node', ['gates/a11y.mjs']),
  contract: () => run('node', ['gates/contract.mjs']),
  budget: () => run('node', ['gates/budget.mjs']),
  e2e: () => run('npx', ['playwright', 'test']),
  smoke: () => { env.TRIES = env.TRIES || '1'; return smokeLocal(); },
};

for (const stage of STAGES.slice(0, STAGES.indexOf(through) + 1)) {
  console.log(`\n== ${stage}`);
  if (!(await steps[stage]())) { console.log(`gate: FAIL at ${stage}`); process.exit(1); }
}
console.log(`gate: PASS through ${through}`);
