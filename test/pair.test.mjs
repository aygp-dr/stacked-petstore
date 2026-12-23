import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { MIN_ROOM, padFor, padded, padding, pairFor, roomFor } from '../queue/pair.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const budget = { files: { 'app.js': 8500, 'style.css': 3000 }, html_page: 6000, scripts_and_styles: 9500, site: 60000 };

test('the room is the least left of every budget the script counts against', () => {
  assert.deepEqual(roomFor({ app: 8130, scripts: 8954, site: 34716 }, budget), { budget: 'app.js', used: 8130, limit: 8500, left: 370 });
  assert.equal(roomFor({ app: 8130, scripts: 9300, site: 34716 }, budget).budget, 'scripts and styles');
  assert.equal(roomFor({ app: 8130, scripts: 8954, site: 59900 }, budget).budget, 'the whole site');
  assert.equal(roomFor({ app: 100, scripts: 200, site: 300 }, { files: {}, scripts_and_styles: 1000 }).budget, 'scripts and styles');
  assert.throws(() => roomFor({ app: 1, scripts: 1, site: 1 }, { files: {} }), /sets no limit/);
});

test('one member fits the room and two do not, for every room a pair is made in', () => {
  const one = { files: { 'app.js': 20000 } };
  for (let left = MIN_ROOM; left <= 12000; left++) {
    const { pad, alone, together } = padFor({ app: 20000 - left, scripts: 0, site: 0 }, one);
    assert.ok(pad <= left && 2 * pad > left, `room ${left}: pad ${pad}`);
    assert.ok(alone <= 20000 && together > 20000, `room ${left}: alone ${alone}, together ${together}`);
    // Both margins are wide, not a byte or two: a quarter of the room under, close to half over.
    assert.ok(left - pad >= Math.floor(left / 4) && 2 * pad - left >= Math.floor(left / 2) - 2, `room ${left}: pad ${pad}`);
  }
  assert.deepEqual(padFor({ app: 8130, scripts: 8954, site: 34716 }, budget), { pad: 277, room: { budget: 'app.js', used: 8130, limit: 8500, left: 370 }, alone: 8407, together: 8684 });
});

test('too little room is refused, with the numbers and what to do', () => {
  const refused = (sizes) => { try { padFor(sizes, budget); } catch (error) { return error.message; } return 'made a pair'; };
  assert.match(refused({ app: 8500 - (MIN_ROOM - 1), scripts: 0, site: 0 }), /^no pair can be made: app\.js has 63 bytes left \(8437 of 8500\).*at least 64.*--pairs 0/);
  assert.match(refused({ app: 8600, scripts: 0, site: 0 }), /^no pair can be made: app\.js has -100 bytes left/);
  assert.match(refused({ app: 0, scripts: 9490, site: 0 }), /^no pair can be made: scripts and styles has 10 bytes left/);
});

test('a padding comment is exactly as long as asked, and says whose it is', () => {
  for (const bytes of [48, 277, 3135]) {
    const comment = padding('scenario 7 p1a', bytes);
    assert.equal(Buffer.byteLength(comment), bytes);
    assert.match(comment, /^\/\* scenario 7 p1a: x+ \*\/\n$/);
  }
  assert.throws(() => padding('scenario 7 p1a', 20), /cannot be as short as 20 bytes/);
});

test('the first member pads the top and the second the bottom; each adds exactly its comment', () => {
  const script = '// script\n{\n  run();\n}\n';
  const comment = padding('p', 40);
  const first = padded(script, 'first', comment);
  const second = padded(script, 'second', comment);
  assert.equal(first, `${comment}${script}`);
  assert.equal(second, `${script}${comment}`);
  assert.equal(padded(first, 'second', comment), `${comment}${script}${comment}`);
  assert.equal(Buffer.byteLength(first) - Buffer.byteLength(script), 40);
});

test('on this commit: a pair is made and the budget stage passes each alone and fails both, or the room is too small and that is said', (t) => {
  if (spawnSync('git', ['rev-parse', '--verify', 'HEAD'], { cwd: ROOT }).status !== 0) return t.skip('not a git checkout');
  let pair;
  try { pair = pairFor({ root: ROOT, base: 'HEAD', basePath: '/stacked-petstore/' }); } catch (error) {
    assert.match(error.message, /^no pair can be made: /);
    return;
  }
  assert.deepEqual(pair.proof, { first: true, second: true, both: false });
  assert.ok(pair.room.left >= MIN_ROOM && pair.pad <= pair.room.left && 2 * pair.pad > pair.room.left);
});
