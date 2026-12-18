// Every script parses: the source modules, and the script the site will serve.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const OUT = process.env.OUT || 'dist';
const here = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /\.m?js$/.test(f)).map((f) => path.join(dir, f)) : []);
const files = [...here('.'), ...here('lib'), ...here('gates'), ...here('test'), ...here('e2e'), ...here('site'), ...here(OUT)];
const findings = [];
for (const file of files) {
  const check = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (check.status !== 0) findings.push(`${file}: ${check.stderr.split('\n').find((line) => /Error/.test(line)) || 'does not parse'}`);
}
for (const finding of findings) console.error(finding);
console.log(`check-js: ${files.length} files, ${findings.length} findings`);
process.exit(findings.length ? 1 : 0);
