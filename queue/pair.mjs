// The pair that passes alone and fails together, cut to the room the site has left.
//
// Each member of a pair adds a comment to site/app.js, one at the top and one at the bottom, so
// the two merge cleanly. How long the comment is cannot be a constant: it has to fit what is left
// of the budget once, and not twice, and what is left moves with every change to the site. So the
// room is measured, on the commit the scenario starts from, built under the path it is deployed
// under, against that commit's own budget.json; and the three builds that matter (the first
// alone, the second alone, both) are put to that commit's own budget stage before any pull request
// is opened. Too little room to make a pair is said plainly instead.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

// Below this, a member's share is too small to hold its own label, and the margins are a handful of bytes.
export const MIN_ROOM = 64;

// Every budget a byte added to the served script counts against. The smallest room is the one that binds.
export function roomFor(sizes, budget) {
  const rooms = [
    { budget: 'app.js', used: sizes.app, limit: budget.files['app.js'] },
    { budget: 'scripts and styles', used: sizes.scripts, limit: budget.scripts_and_styles },
    { budget: 'the whole site', used: sizes.site, limit: budget.site },
  ].filter((room) => Number.isFinite(room.limit)).map((room) => ({ ...room, left: room.limit - room.used }));
  if (!rooms.length) throw new Error('no pair can be made: budget.json sets no limit that the served script counts against');
  return rooms.reduce((least, room) => (room.left < least.left ? room : least));
}

// Three quarters of the room: one member leaves a quarter of it unused, two overshoot it by half.
// Any share above a half and up to the whole would do; this one keeps both margins wide.
export function padFor(sizes, budget) {
  const room = roomFor(sizes, budget);
  if (room.left < MIN_ROOM) {
    throw new Error(`no pair can be made: ${room.budget} has ${room.left} bytes left (${room.used} of ${room.limit}), and a pair that fits alone and fails together needs at least ${MIN_ROOM}. Run with --pairs 0, or make room in budget.json or in the site.`);
  }
  const pad = Math.floor((room.left * 3) / 4);
  return { pad, room, alone: room.used + pad, together: room.used + 2 * pad };
}

// A comment of exactly `bytes` bytes, newline included, that says whose it is.
export function padding(label, bytes) {
  const open = `/* ${label}: `;
  const close = ' */\n';
  const fill = bytes - Buffer.byteLength(open) - Buffer.byteLength(close);
  if (fill < 1) throw new Error(`a padding comment for "${label}" cannot be as short as ${bytes} bytes`);
  return `${open}${'x'.repeat(fill)}${close}`;
}

// site/app.js with one member's comment: the first at the top, the second at the bottom.
export function padded(script, which, comment) {
  const body = script.trim();
  return which === 'first' ? `${comment}${body}\n` : `${body}\n${comment}`;
}

function sizesOf(out) {
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
  const files = walk(out);
  const size = (file) => fs.statSync(file).size;
  return {
    app: size(path.join(out, 'app.js')),
    scripts: files.filter((file) => /\.(js|css)$/.test(file)).reduce((sum, file) => sum + size(file), 0),
    site: files.reduce((sum, file) => sum + size(file), 0),
  };
}

// Measure `base` (a commit in the clone at `root`), choose the pad, and prove the pair with the
// commit's own build and budget stage. Returns the numbers; throws when no pair can be made or
// when the budget stage does not agree with the arithmetic.
export function pairFor({ root, base, basePath = '/', label = 'pair' }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scenario-pair-'));
  try {
    const tar = path.join(dir, 'base.tar');
    const run = (command, args, options = {}) => spawnSync(command, args, { encoding: 'utf8', ...options });
    const archived = run('git', ['archive', '--format=tar', '-o', tar, base], { cwd: root });
    if (archived.status !== 0) throw new Error(`could not read ${base}: ${archived.stderr.trim()}`);
    const tree = path.join(dir, 'tree');
    fs.mkdirSync(tree);
    if (run('tar', ['-xf', tar, '-C', tree]).status !== 0) throw new Error(`could not unpack ${base}`);
    for (const needed of ['budget.json', 'gates/budget.mjs', 'build.mjs', 'site/app.js']) {
      if (!fs.existsSync(path.join(tree, needed))) throw new Error(`no pair can be made: ${base} has no ${needed}. Run with --pairs 0.`);
    }
    const script = fs.readFileSync(path.join(tree, 'site', 'app.js'), 'utf8');
    // No planted fault, no deploy build: the site as a pull request's gate and the staging run build it.
    const env = { ...process.env, FAULT: 'none', BASE: basePath, BUILD_SHA: base, DEPLOY: '' };
    const build = (out, source) => {
      fs.writeFileSync(path.join(tree, 'site', 'app.js'), source);
      const built = run('node', ['build.mjs'], { cwd: tree, env: { ...env, OUT: out } });
      if (built.status !== 0) throw new Error(`the build of ${base} failed: ${built.stderr.trim() || built.stdout.trim()}`);
    };
    const fits = (out) => run('node', ['gates/budget.mjs'], { cwd: tree, env: { ...env, OUT: out } }).status === 0;

    build('dist-base', script);
    const sizes = sizesOf(path.join(tree, 'dist-base'));
    const budget = JSON.parse(fs.readFileSync(path.join(tree, 'budget.json'), 'utf8'));
    if (!fits('dist-base')) throw new Error(`no pair can be made: ${base} is over its own budget before anything is added`);
    const chosen = padFor(sizes, budget);
    const first = padded(script, 'first', padding(`${label} first`, chosen.pad));
    const second = padded(script, 'second', padding(`${label} second`, chosen.pad));
    const both = padded(first, 'second', padding(`${label} second`, chosen.pad));
    build('dist-first', first);
    build('dist-second', second);
    build('dist-both', both);
    const proof = { first: fits('dist-first'), second: fits('dist-second'), both: fits('dist-both') };
    if (!proof.first || !proof.second || proof.both) {
      throw new Error(`the pair does not hold on ${base}: with ${chosen.pad} bytes each, the budget stage ${proof.first ? 'passes' : 'fails'} the first alone, ${proof.second ? 'passes' : 'fails'} the second alone and ${proof.both ? 'passes' : 'fails'} the two together; it must pass, pass and fail`);
    }
    return { ...chosen, sizes, basePath, base, proof };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// One line for a person: what was measured and what each member adds.
export const describePair = (pair) => `pair: ${pair.room.budget} is ${pair.room.used} of ${pair.room.limit} bytes under ${pair.basePath}, ${pair.room.left} left; each member adds ${pair.pad}: alone ${pair.alone}, together ${pair.together}. The budget stage passes each alone and fails the two together.`;
