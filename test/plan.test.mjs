import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { FAULTS } from '../faults.mjs';

const script = fileURLToPath(new URL('../fault-plan.mjs', import.meta.url));
const plan = (seed, n) => JSON.parse(spawnSync(process.execPath, [script, String(seed), String(n)], { encoding: 'utf8', env: { ...process.env, FAULT: 'none' } }).stdout);

test('the same seed gives the same plan', () => {
  assert.deepEqual(plan(7, 50), plan(7, 50));
  assert.notDeepEqual(plan(7, 50).plan, plan(8, 50).plan);
});

test('about one change in five carries a fault, and every fault names a real gate', () => {
  const { plan: changes, failing } = plan(3, 2000);
  assert.ok(failing > 2000 * 0.16 && failing < 2000 * 0.24, `failing share was ${failing / 2000}`);
  for (const change of changes.filter((c) => c.fault !== 'none')) assert.equal(change.caughtBy, FAULTS[change.fault].caughtBy);
});

test('every fault says which gate must catch it', () => {
  const gates = new Set(['lint-src', 'deps', 'unit', 'build', 'secrets', 'check-js', 'lint-dist', 'a11y', 'contract', 'budget', 'e2e', 'smoke']);
  for (const [name, fault] of Object.entries(FAULTS)) assert.ok(gates.has(fault.caughtBy), `${name} names ${fault.caughtBy}`);
});
