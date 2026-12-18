// lint.mjs src: the data the build reads. lint.mjs dist: the files about to be deployed.
// Zero findings or it fails; there is no warning tier.
import fs from 'node:fs';
import path from 'node:path';
import { fault } from './faults.mjs';

const mode = process.argv[2];
const findings = [];
const BASE = process.env.BASE || '/';
const OUT = process.env.OUT || 'dist';
const SHA = process.env.BUILD_SHA || 'dev';

if (mode === 'src') {
  const pets = JSON.parse(fs.readFileSync('data/pets.json', 'utf8'));
  if (fault() === 'bad-data') pets.push({ ...pets[0] });
  const seen = new Set();
  for (const pet of pets) {
    const where = `data/pets.json ${pet.id}`;
    if (!/^[a-z0-9-]+$/.test(pet.id || '')) findings.push(`${where}: id must be lowercase letters, digits, hyphens`);
    if (seen.has(pet.id)) findings.push(`${where}: duplicate id`);
    seen.add(pet.id);
    if (!String(pet.name || '').trim()) findings.push(`${where}: empty name`);
    if (!['dog', 'cat', 'rabbit', 'parrot'].includes(pet.species)) findings.push(`${where}: unknown species ${pet.species}`);
    if (!Number.isInteger(pet.age) || pet.age < 0 || pet.age > 30) findings.push(`${where}: age must be an integer 0-30`);
  }
} else if (mode === 'dist') {
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
  const files = walk(OUT);
  const resolves = (href) => {
    const rel = decodeURIComponent(href.slice(BASE.length).split('#')[0].split('?')[0]);
    const target = path.join(OUT, rel);
    return rel === '' || fs.existsSync(rel.endsWith('/') ? path.join(target, 'index.html') : target);
  };
  for (const file of files) {
    if (file.endsWith('.json')) { try { JSON.parse(fs.readFileSync(file, 'utf8')); } catch { findings.push(`${file}: invalid JSON`); } continue; }
    if (!file.endsWith('.html')) continue;
    const html = fs.readFileSync(file, 'utf8');
    if (!html.startsWith('<!DOCTYPE html>')) findings.push(`${file}: missing doctype`);
    if (!/<html lang="[a-z-]+">/.test(html)) findings.push(`${file}: missing lang`);
    const titles = html.match(/<title>([^<]*)<\/title>/g) || [];
    if (titles.length !== 1 || /<title>\s*<\/title>/.test(titles[0])) findings.push(`${file}: needs exactly one non-empty title`);
    if (!html.includes(`<meta name="x-build" content="${SHA}">`)) findings.push(`${file}: x-build is not ${SHA}`);
    const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
    for (const id of ids.filter((id, i) => ids.indexOf(id) !== i)) findings.push(`${file}: duplicate id ${id}`);
    for (const [, attr, url] of html.matchAll(/\s(href|src)="([^"]+)"/g)) {
      if (/^[a-z]+:/i.test(url) || url.startsWith('//')) findings.push(`${file}: external ${attr} ${url}`);
      else if (!url.startsWith(BASE)) findings.push(`${file}: ${attr} ${url} does not start with ${BASE}`);
      else if (!resolves(url)) findings.push(`${file}: broken ${attr} ${url}`);
    }
  }
} else {
  console.error('usage: node lint.mjs src|dist'); process.exit(2);
}

for (const finding of findings) console.error(finding);
console.log(`lint ${mode}: ${findings.length} findings`);
process.exit(findings.length ? 1 : 0);
