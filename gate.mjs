// The PR gate: each stage in order, stop at the first failure and name it.
// node gate.mjs [--through STAGE]
import { spawn, spawnSync } from 'node:child_process';

const STAGES = ['lint-src', 'build', 'lint-dist', 'e2e', 'smoke'];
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
  build: () => run('node', ['build.mjs']),
  'lint-dist': () => run('node', ['lint.mjs', 'dist']),
  e2e: () => run('npx', ['playwright', 'test']),
  smoke: () => { env.TRIES = env.TRIES || '1'; return smokeLocal(); },
};

for (const stage of STAGES.slice(0, STAGES.indexOf(through) + 1)) {
  console.log(`\n== ${stage}`);
  if (!(await steps[stage]())) { console.log(`gate: FAIL at ${stage}`); process.exit(1); }
}
console.log(`gate: PASS through ${through}`);
