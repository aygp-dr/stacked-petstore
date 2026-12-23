// What others rely on: the routes that exist, the fields of the two JSON endpoints, and the tools an in-browser agent is offered.
// Removing or renaming any of them is a breaking change and has to be made in contract.json, in the same change, where a reviewer sees it.
import fs from 'node:fs';
import path from 'node:path';
import { routesFor } from '../lib/pets.mjs';
import { declaredTools, toolFindings } from '../lib/tools.mjs';

const OUT = process.env.OUT || 'dist';
const contract = JSON.parse(fs.readFileSync('contract.json', 'utf8'));
const pets = JSON.parse(fs.readFileSync('data/pets.json', 'utf8'));
const findings = [];
const expected = [...contract.routes, ...(contract.pet_pages ? routesFor(pets).filter((r) => /^pets\/.+\/$/.test(r)) : [])];
for (const route of expected) {
  const file = path.join(OUT, route.endsWith('/') || route === '' ? path.join(route, 'index.html') : route);
  if (!fs.existsSync(file)) findings.push(`route ${route || '/'}: promised by contract.json, not built`);
}
for (const [file, fields] of Object.entries(contract.json)) {
  let data = null;
  try { data = JSON.parse(fs.readFileSync(path.join(OUT, file), 'utf8')); } catch { findings.push(`${file}: missing or not JSON`); continue; }
  for (const [field, type] of Object.entries(fields)) if (typeof data[field] !== type) findings.push(`${file}: field ${field} should be a ${type}, is ${data[field] === undefined ? 'absent' : typeof data[field]}`);
}
for (const [route, ids] of Object.entries(contract.ids)) {
  const html = fs.existsSync(path.join(OUT, route, 'index.html')) ? fs.readFileSync(path.join(OUT, route, 'index.html'), 'utf8') : '';
  for (const id of ids) if (!html.includes(`id="${id}"`)) findings.push(`route ${route || '/'}: element #${id} promised by contract.json, not found`);
}
const script = fs.existsSync(path.join(OUT, 'app.js')) ? fs.readFileSync(path.join(OUT, 'app.js'), 'utf8') : '';
findings.push(...toolFindings(declaredTools(script), contract.tools));
for (const finding of findings) console.error(finding);
console.log(`contract: ${findings.length} findings`);
process.exit(findings.length ? 1 : 0);
