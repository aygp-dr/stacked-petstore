// Pure helpers shared by the build, the source lint and the unit tests. No file access here.
import { fault } from '../faults.mjs';

export const SPECIES = ['dog', 'cat', 'rabbit', 'parrot'];

export const esc = (text) => String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export function ageText(age) {
  if (age === 0) return 'under a year';
  if (age === 1) return fault() === 'age-plural' ? '1 years' : '1 year';
  return `${age} years`;
}

export const speciesOf = (pets) => [...new Set(pets.map((pet) => pet.species))].sort();

// Every route the site serves, relative to its base. The contract check and the build agree through this.
export const routesFor = (pets) => ['', 'pets/', 'faq/', 'contact/', ...pets.map((pet) => `pets/${pet.id}/`)];

export function validatePets(pets) {
  const findings = [];
  const seen = new Set();
  for (const pet of pets) {
    const where = `data/pets.json ${pet.id}`;
    if (!/^[a-z0-9-]+$/.test(pet.id || '')) findings.push(`${where}: id must be lowercase letters, digits, hyphens`);
    if (seen.has(pet.id)) findings.push(`${where}: duplicate id`);
    seen.add(pet.id);
    if (!String(pet.name || '').trim()) findings.push(`${where}: empty name`);
    if (!SPECIES.includes(pet.species)) findings.push(`${where}: unknown species ${pet.species}`);
    if (!Number.isInteger(pet.age) || pet.age < 0 || pet.age > 30) findings.push(`${where}: age must be an integer 0-30`);
  }
  return findings;
}

// What a tool tells an agent about a pet: the words its page shows, not the raw record.
export const petView = (pet) => ({ id: pet.id, name: pet.name, species: pet.species, age: ageText(pet.age) });

// The catalogue, narrowed by species, by part of a name, or both. It stands alone on purpose (no imports,
// nothing from outside its own arguments): the build writes this function's source into the served
// script, so the page's tools and the developer check's tests run one definition.
export function searchPets(pets, { species = '', query = '' } = {}) {
  const wanted = String(query).trim().toLowerCase();
  return pets.filter((pet) => (!species || pet.species === species) && pet.name.toLowerCase().includes(wanted));
}
