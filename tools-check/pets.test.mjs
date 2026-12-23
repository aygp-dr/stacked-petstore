// Part of the developer check (npm run check:tools): the search and the wording the agent tools answer with.
// The gate's unit stage runs test/*.test.mjs and does not find this.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { petView, searchPets } from '../lib/pets.mjs';

const pets = JSON.parse(fs.readFileSync(new URL('../data/pets.json', import.meta.url), 'utf8'));

test('a search with nothing asked returns every pet, in the catalogue\'s order', () => {
  assert.deepEqual(searchPets(pets), pets);
  assert.deepEqual(searchPets(pets, {}), pets);
  assert.deepEqual(searchPets(pets, { species: '', query: '  ' }), pets);
});

test('a search narrows by species, by part of a name in any case, or by both', () => {
  assert.deepEqual(searchPets(pets, { species: 'cat' }).map((pet) => pet.id), ['miso', 'tofu', 'olive']);
  assert.deepEqual(searchPets(pets, { query: 'WOBBLES' }).map((pet) => pet.id), ['captain']);
  assert.deepEqual(searchPets(pets, { species: 'dog', query: 'p' }).map((pet) => pet.id), ['pepper', 'captain']);
  assert.deepEqual(searchPets(pets, { species: 'fish' }), []);
  assert.deepEqual(searchPets(pets, { query: 7 }), []);
});

test('the search function stands alone: its source runs with nothing else in scope', () => {
  const copy = new Function(`return (${searchPets})`)();
  assert.deepEqual(copy(pets, { species: 'rabbit' }), searchPets(pets, { species: 'rabbit' }));
});

test('a tool describes a pet in the words its page uses', () => {
  assert.deepEqual(petView({ id: 'pepper', name: 'Pepper', species: 'dog', age: 0, note: 'not passed on' }), { id: 'pepper', name: 'Pepper', species: 'dog', age: 'under a year' });
});
