// digest(dir): one sha256 over every file of a built site, by path and content. The same
// build gives the same digest, so a deploy can prove it has the build staging validated.
//   node queue/digest.mjs DIR            print the digest
//   node queue/digest.mjs DIR EXPECTED   exit 1 unless the digest is EXPECTED
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

// version.json and health.json are left out: they are the production stamp (stamp.mjs),
// written per environment at deploy time, and are checked by the smoke test instead.
export const STAMPED = ['version.json', 'health.json'];

export function digest(dir) {
  const walk = (at) => fs.readdirSync(at, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walk(path.join(at, entry.name)) : [path.join(at, entry.name)]));
  const hash = crypto.createHash('sha256');
  for (const file of walk(dir).map((f) => path.relative(dir, f).split(path.sep).join('/')).filter((f) => !STAMPED.includes(f)).sort()) {
    hash.update(`${file}\0${crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, file))).digest('hex')}\n`);
  }
  return hash.digest('hex');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [dir, expected] = process.argv.slice(2);
  if (!dir || !fs.existsSync(dir)) { console.error('usage: node queue/digest.mjs DIR [EXPECTED]'); process.exit(2); }
  const got = digest(dir);
  if (expected && got !== expected) { console.error(`digest: ${dir} is ${got}, expected ${expected}: this is not the build that was validated`); process.exit(1); }
  console.log(expected ? `digest: ${dir} is the validated build (${got})` : got);
}
