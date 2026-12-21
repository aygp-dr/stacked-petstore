// Only the queue may write. main accepts a commit that carries the `queue` status, and any
// workflow here that can write statuses (or checks, which satisfy the same rule) could set
// it; any that can write contents could move the production tag or the queue's refs. So the set of workflows holding those
// permissions is part of the queue's design, and this refuses a change that widens it.
//
// The directory's structure is its names (GitHub reads no subdirectories), so the names are
// linted too: every workflow in queue/names.mjs exists, every file and its `name:` carry the
// same two-digit stage, and every check the queue waits for is reported, under that name, by
// a workflow that runs on a pull request. A required check that nothing reports would never be
// green; the queue would admit nothing, which is safe and silent.
//
//   node queue/lint-workflows.mjs [DIR]     zero findings or exit 1
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { WORKFLOWS, CHECKS } from './names.mjs';

const WRITER = WORKFLOWS.drain;   // the one workflow that may hold write permissions on the repository
const GUARDED = ['contents', 'statuses', 'checks']; // can move main, the tag or the queue's refs, or report a required check
const ONLY_BY_HAND = { [WORKFLOWS.drain]: ['schedule', 'workflow_dispatch'], [WORKFLOWS.production]: ['workflow_dispatch'] };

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

// The names: stage numbers, the workflows the queue knows by name, and the checks it waits for.
export function structure(dir = '.github/workflows', { workflows = WORKFLOWS, required = CHECKS.required } = {}) {
  const findings = [];
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => /\.ya?ml$/.test(name)).sort() : [];
  const reportedOnPullRequests = new Set();
  for (const file of files) {
    const lines = fs.readFileSync(path.join(dir, file), 'utf8').split('\n');
    const stage = file.match(/^(\d\d)-/);
    const name = (lines.find((line) => /^name:/.test(line)) || '').slice(5).trim();
    if (!stage) findings.push(`${file}: the file name does not start with a two-digit stage`);
    else if (!name.startsWith(`${stage[1]} `)) findings.push(`${file}: its name is "${name}"; it must start with the stage, "${stage[1]} "`);
    // A job's own `name:` is the check it reports. Job keys sit at two spaces, their `name:` at four.
    const jobs = lines.filter((line) => /^ {4}name:/.test(line)).map((line) => line.slice(9).trim());
    if (triggers(lines.map((line) => line.replace(/\s+#.*$/, ''))).includes('pull_request')) for (const job of jobs) reportedOnPullRequests.add(job);
  }
  for (const [role, file] of Object.entries(workflows)) if (!files.includes(file)) findings.push(`${file}: named in queue/names.mjs (${role}) and not in ${dir}`);
  for (const file of files) if (!Object.values(workflows).includes(file)) findings.push(`${file}: not named in queue/names.mjs`);
  for (const check of required) if (!reportedOnPullRequests.has(check)) findings.push(`required check "${check}": no workflow that runs on a pull request has a job of that name`);
  return { findings, files };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { findings, files } = lint(process.argv[2]);
  if (!process.argv[2]) findings.push(...structure().findings);
  for (const finding of findings) console.error(finding);
  console.log(`lint workflows: ${files.length} files, ${findings.length} findings`);
  process.exit(findings.length || !files.length ? 1 : 0);
}
