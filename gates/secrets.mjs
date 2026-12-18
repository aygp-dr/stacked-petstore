// No secret in the source tree, and none in what is about to be deployed.
// node gates/secrets.mjs            both: tracked files, then the built output
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { scanText } from '../lib/secrets.mjs';

const OUT = process.env.OUT || 'dist';
const walk = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)])) : []);
const tracked = spawnSync('git', ['ls-files'], { encoding: 'utf8' });
const source = tracked.status === 0 ? tracked.stdout.split('\n').filter(Boolean) : walk('.').filter((f) => !/^(node_modules|dist|\.selftest|\.git)\//.test(f));
const findings = [];
for (const file of [...source.filter((f) => fs.existsSync(f) && !f.endsWith('package-lock.json')), ...walk(OUT)]) {
  const data = fs.readFileSync(file);
  if (data.includes(0)) continue;                       // binary
  findings.push(...scanText(data.toString('utf8'), file));
}
for (const finding of findings) console.error(finding);
console.log(`secrets: ${findings.length} findings`);
process.exit(findings.length ? 1 : 0);
