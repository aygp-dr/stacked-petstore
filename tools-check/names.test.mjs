// Part of the developer check (npm run check:tools). The gate's unit stage runs test/*.test.mjs and does not find this.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { declaredTools, toolFindings } from './names.mjs';

const script = (...names) => names.map((name) => `  tool('${name}', 'what it does', {}, {}, () => 1);`).join('\n');
const read = (file) => fs.readFileSync(new URL(file, import.meta.url), 'utf8');

test('tool names are read from the script, in order', () => {
  assert.deepEqual(declaredTools(script('search_pets', 'get_pet')), ['search_pets', 'get_pet']);
  assert.deepEqual(declaredTools('const stool = 1; retool("x"); tooltip(\'y\');'), []);
  assert.deepEqual(declaredTools(''), []);
  assert.deepEqual(declaredTools("  // as in tool('example', ...)\n  tool('real', 'x');"), ['real']);
});

test('a script that offers what is expected has no findings', () => {
  assert.deepEqual(toolFindings([], { max: 6, names: [] }), []);
  assert.deepEqual(toolFindings(['a', 'b'], { max: 6, names: ['a', 'b'] }), []);
});

test('a tool that was renamed or removed, and one that is not expected, are findings', () => {
  const renamed = toolFindings(['search_pets', 'pet_details'], { max: 6, names: ['search_pets', 'get_pet'] });
  assert.equal(renamed.length, 2);
  assert.match(renamed[0], /^tool get_pet: expected, not offered/);
  assert.match(renamed[1], /^tool pet_details: offered by the script, not expected/);
  assert.match(toolFindings(['search_pets'], { max: 6, names: ['search_pets', 'get_pet'] }).join('\n'), /tool get_pet: expected/);
});

test('more tools than the limit is a finding of its own', () => {
  const seven = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
  assert.deepEqual(toolFindings(seven, { max: 6, names: seven }), ['tools: 7 offered, at most 6']);
});

test('a name the registry would refuse, or one declared twice, is a finding', () => {
  assert.match(toolFindings(['get pet'], { max: 6, names: ['get pet'] }).join('\n'), /a name is 1 to 128/);
  assert.match(toolFindings(['a', 'a'], { max: 6, names: ['a', 'a'] }).join('\n'), /declared more than once/);
});

test('the store\'s script declares the tools this check expects', () => {
  assert.deepEqual(toolFindings(declaredTools(read('../site/app.js')), JSON.parse(read('./expected.json'))), []);
});
