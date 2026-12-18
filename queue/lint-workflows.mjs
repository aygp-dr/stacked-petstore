// Only the queue may write. main accepts a commit that carries the `queue` status, and any
// workflow here that can write statuses (or checks, which satisfy the same rule) could set
// it; any that can write contents could move the production tag or the queue's refs. So the set of workflows holding those
// permissions is part of the queue's design, and this refuses a change that widens it.
//
//   node queue/lint-workflows.mjs [DIR]     zero findings or exit 1
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const WRITER = 'queue.yml';                       // the one workflow that may hold write permissions on the repository
const GUARDED = ['contents', 'statuses', 'checks']; // can move main, the tag or the queue's refs, or report a required check
const ONLY_BY_HAND = { 'queue.yml': ['schedule', 'workflow_dispatch'], 'deploy.yml': ['workflow_dispatch'] };

// The top-level keys of `on:`, without a YAML parser: enough for workflows written one key per line.
function triggers(lines) {
  const start = lines.findIndex((line) => /^on:/.test(line));
  if (start < 0) return [];
  const inline = lines[start].slice(3).trim();
  if (inline.startsWith('[')) return inline.replace(/[[\]\s]/g, '').split(',').filter(Boolean);
  if (inline) return [inline];
  const found = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line)) break;
    const key = line.match(/^ {2}([a-z_]+):/);
    if (key) found.push(key[1]);
  }
  return found;
}

export function lint(dir = '.github/workflows') {
  const findings = [];
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => /\.ya?ml$/.test(name)).sort() : [];
  for (const file of files) {
    const lines = fs.readFileSync(path.join(dir, file), 'utf8').split('\n').map((line) => line.replace(/\s+#.*$/, ''));
    const say = (text) => findings.push(`${file}: ${text}`);
    if (!lines.some((line) => /^permissions:/.test(line))) say('no top-level permissions: the token would get the repository default');
    for (const line of lines) {
      if (/^\s*permissions:\s*write-all/.test(line)) say('permissions: write-all');
      // Block style, flow style ({contents: write}) and quoted values all count.
      for (const granted of line.matchAll(/["']?\b([a-z-]+)["']?\s*:\s*["']?write\b/g)) {
        if (GUARDED.includes(granted[1]) && file !== WRITER) say(`${granted[1]}: write. Only ${WRITER} may hold it`);
      }
    }
    const on = triggers(lines);
    if (on.includes('pull_request_target')) say('pull_request_target is not used here');
    if (ONLY_BY_HAND[file]) for (const trigger of on.filter((name) => !ONLY_BY_HAND[file].includes(name))) say(`trigger ${trigger}: ${file} runs only on ${ONLY_BY_HAND[file].join(' and ')}`);
    if (ONLY_BY_HAND[file] && !on.length) say('no triggers found');
  }
  return { findings, files };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { findings, files } = lint(process.argv[2]);
  for (const finding of findings) console.error(finding);
  console.log(`lint workflows: ${files.length} files, ${findings.length} findings`);
  process.exit(findings.length || !files.length ? 1 : 0);
}
