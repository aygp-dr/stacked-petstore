// Page weight is a budget the whole site shares. Two changes can each fit and together not.
import fs from 'node:fs';
import path from 'node:path';

const OUT = process.env.OUT || 'dist';
const budget = JSON.parse(fs.readFileSync('budget.json', 'utf8'));
const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
const files = walk(OUT);
const size = (file) => fs.statSync(file).size;
const findings = [];
const check = (what, bytes, limit) => { if (bytes > limit) findings.push(`${what}: ${bytes} bytes, budget ${limit}`); };
for (const [name, limit] of Object.entries(budget.files)) if (fs.existsSync(path.join(OUT, name))) check(name, size(path.join(OUT, name)), limit);
for (const file of files.filter((f) => f.endsWith('.html'))) check(file, size(file), budget.html_page);
const scripts = files.filter((f) => /\.(js|css)$/.test(f)).reduce((sum, f) => sum + size(f), 0);
check('all scripts and styles', scripts, budget.scripts_and_styles);
check('whole site', files.reduce((sum, f) => sum + size(f), 0), budget.site);
for (const finding of findings) console.error(finding);
console.log(`budget: scripts and styles ${scripts} of ${budget.scripts_and_styles} bytes; ${findings.length} findings`);
process.exit(findings.length ? 1 : 0);
