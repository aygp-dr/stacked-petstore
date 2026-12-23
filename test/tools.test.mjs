import test from 'node:test';
import assert from 'node:assert/strict';
import { declaredTools, toolFindings } from '../lib/tools.mjs';

const script = (...names) => names.map((name) => `  tool('${name}', 'what it does', {}, {}, () => 1);`).join('\n');

test('tool names are read from the script, in order', () => {
  assert.deepEqual(declaredTools(script('search_pets', 'get_pet')), ['search_pets', 'get_pet']);
  assert.deepEqual(declaredTools('const stool = 1; retool("x"); tooltip(\'y\');'), []);
  assert.deepEqual(declaredTools(''), []);
  assert.deepEqual(declaredTools("  // as in tool('example', ...)\n  tool('real', 'x');"), ['real']);
});

test('a script that offers what the contract lists has no findings', () => {
  assert.deepEqual(toolFindings([], { max: 6, names: [] }), []);
  assert.deepEqual(toolFindings(['a', 'b'], { max: 6, names: ['a', 'b'] }), []);
});

test('more or fewer tools than the contract lists is a finding', () => {
  assert.match(toolFindings(['a'], { max: 6, names: [] }).join('\n'), /offers 1 \(a\), contract\.json lists 0/);
  assert.match(toolFindings([], { max: 6, names: ['a'] }).join('\n'), /offers 0 \(none\), contract\.json lists 1/);
});

test('more tools than the limit is a finding of its own', () => {
  const seven = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
  assert.ok(toolFindings(seven, { max: 6, names: seven }).some((finding) => finding === 'tools: 7 offered, at most 6'));
});

test('a name the registry would refuse, or one declared twice, is a finding', () => {
  assert.match(toolFindings(['get pet'], { max: 6, names: ['get pet'] }).join('\n'), /a name is 1 to 128/);
  assert.match(toolFindings(['a', 'a'], { max: 6, names: ['a', 'a'] }).join('\n'), /declared more than once/);
});

test('a tool that was renamed or removed is a breaking change; one that is not listed is a finding too', () => {
  const renamed = toolFindings(['search_pets', 'pet_details'], { max: 6, names: ['search_pets', 'get_pet'] });
  assert.equal(renamed.length, 2);
  assert.match(renamed[0], /^tool get_pet: promised by contract\.json, not offered/);
  assert.match(renamed[1], /^tool pet_details: offered by the served script, not listed/);
  assert.match(toolFindings(['search_pets'], { max: 6, names: ['search_pets', 'get_pet'] }).join('\n'), /tool get_pet: promised/);
});
