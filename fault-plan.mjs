// node fault-plan.mjs SEED N: which of N test changes carry which fault.
// 80% none; 20% one fault, chosen evenly. Same seed, same plan.
import { FAULTS } from './faults.mjs';

const [seed = 1, n = 5] = process.argv.slice(2).map(Number);
let state = seed >>> 0;
const random = () => { state = (state + 0x6d2b79f5) >>> 0; let t = state; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const names = Object.keys(FAULTS);
const plan = Array.from({ length: n }, (_, i) => {
  const planted = random() < 0.2 ? names[Math.floor(random() * names.length)] : 'none';
  return { change: i + 1, fault: planted, caughtBy: planted === 'none' ? null : FAULTS[planted].caughtBy };
});
console.log(JSON.stringify({ seed, n, failing: plan.filter((p) => p.fault !== 'none').length, plan }, null, 2));
