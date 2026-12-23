import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { ageText, esc, petView, routesFor, searchPets, speciesOf, validatePets, SPECIES } from '../lib/pets.mjs';

const pets = JSON.parse(fs.readFileSync(new URL('../data/pets.json', import.meta.url), 'utf8'));

test('an age reads as a person would say it', () => {
  assert.equal(ageText(0), 'under a year');
  assert.equal(ageText(1), '1 year');
  assert.equal(ageText(2), '2 years');
  assert.equal(ageText(14), '14 years');
});

test('text is escaped for HTML, including quotes', () => {
  assert.equal(esc(`<a href="x">Tom & Jerry's</a>`), '&lt;a href=&quot;x&quot;&gt;Tom &amp; Jerry&#39;s&lt;/a&gt;');
  assert.equal(esc(7), '7');
});

test('species are unique and sorted', () => {
  assert.deepEqual(speciesOf(pets), [...SPECIES].sort());
  assert.deepEqual(speciesOf([]), []);
});

test('every pet gets a route, and the four fixed routes come first', () => {
  const routes = routesFor(pets);
  assert.deepEqual(routes.slice(0, 4), ['', 'pets/', 'faq/', 'contact/']);
  assert.equal(routes.length, 4 + pets.length);
  assert.equal(new Set(routes).size, routes.length);
});

test('the shipped data is valid', () => {
  assert.deepEqual(validatePets(pets), []);
});

test('invalid data is reported, one finding per problem', () => {
  const bad = [{ id: 'ok', name: 'Ok', species: 'dog', age: 1 }, { id: 'ok', name: '', species: 'dragon', age: -1 }, { id: 'Bad Id', name: 'X', species: 'cat', age: 1.5 }];
  const findings = validatePets(bad);
  for (const expected of ['duplicate id', 'empty name', 'unknown species dragon', 'age must be an integer', 'id must be lowercase']) {
    assert.ok(findings.some((f) => f.includes(expected)), `missing finding: ${expected}`);
  }
});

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
