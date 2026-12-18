// The built pages are usable without a mouse or a screen: one heading, a language, labelled fields, named controls.
import fs from 'node:fs';
import path from 'node:path';

const OUT = process.env.OUT || 'dist';
const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
const text = (html) => html.replace(/<[^>]+>/g, '').trim();
const findings = [];
for (const file of walk(OUT).filter((f) => f.endsWith('.html'))) {
  const html = fs.readFileSync(file, 'utf8');
  const count = (re) => (html.match(re) || []).length;
  if (count(/<h1[\s>]/g) !== 1) findings.push(`${file}: needs exactly one h1, has ${count(/<h1[\s>]/g)}`);
  if (!/<html lang="[a-z-]+">/.test(html)) findings.push(`${file}: no language on the html element`);
  const labelled = new Set([...html.matchAll(/<label for="([^"]+)"/g)].map((m) => m[1]));
  for (const [, tag, attrs] of html.matchAll(/<(input|textarea|select)\b([^>]*)>/g)) {
    const id = (attrs.match(/\bid="([^"]+)"/) || [])[1];
    if (!id || !labelled.has(id)) findings.push(`${file}: ${tag}${id ? ` #${id}` : ''} has no label`);
  }
  for (const [, inner] of html.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/g)) if (!text(inner)) findings.push(`${file}: a button has no text`);
  for (const [, inner] of html.matchAll(/<a\b[^>]*>([\s\S]*?)<\/a>/g)) if (!text(inner)) findings.push(`${file}: a link has no text`);
  for (const [, attrs] of html.matchAll(/<img\b([^>]*)>/g)) if (!/\balt="/.test(attrs)) findings.push(`${file}: an image has no alt text`);
}
for (const finding of findings) console.error(finding);
console.log(`a11y: ${findings.length} findings`);
process.exit(findings.length ? 1 : 0);
