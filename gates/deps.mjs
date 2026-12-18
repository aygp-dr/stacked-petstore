// Dependencies are a decision, not a side effect: only the allowed ones, pinned exactly, with the lock in step.
import fs from 'node:fs';
import { fault } from '../faults.mjs';

const ALLOWED = new Set(['@playwright/test']);
const manifest = JSON.parse(fs.readFileSync('package.json', 'utf8'));
const lock = JSON.parse(fs.readFileSync('package-lock.json', 'utf8'));
const declared = { ...(manifest.dependencies || {}), ...(manifest.devDependencies || {}) };
if (fault() === 'unpinned-dependency') declared['@playwright/test'] = `^${declared['@playwright/test']}`;
const locked = { ...(lock.packages?.['']?.dependencies || {}), ...(lock.packages?.['']?.devDependencies || {}) };
const findings = [];
for (const [name, version] of Object.entries(declared)) {
  if (!ALLOWED.has(name)) findings.push(`${name}: not an allowed dependency; adding one is a decision for the owner`);
  if (!/^\d+\.\d+\.\d+$/.test(version)) findings.push(`${name}: ${version} is not pinned to an exact version`);
  if (locked[name] !== version) findings.push(`${name}: package.json says ${version}, the lock says ${locked[name] ?? 'nothing'}`);
}
for (const name of Object.keys(locked)) if (!(name in declared)) findings.push(`${name}: in the lock but not in package.json`);
for (const finding of findings) console.error(finding);
console.log(`deps: ${findings.length} findings`);
process.exit(findings.length ? 1 : 0);
