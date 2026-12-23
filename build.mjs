// Renders every route of the store as a static page: dist/<route>/index.html.
import fs from 'node:fs';
import path from 'node:path';
import { fault } from './faults.mjs';
import { ageText, esc, petView, searchPets, speciesOf } from './lib/pets.mjs';

const FAULT = fault();
const SHA = process.env.BUILD_SHA || 'dev';
const BASE = process.env.BASE || '/';
const OUT = process.env.OUT || 'dist';
const DEPLOY = process.env.DEPLOY === '1';

if (FAULT === 'build-crash') { console.error('build: planted fault build-crash'); process.exit(1); }

const pets = JSON.parse(fs.readFileSync('data/pets.json', 'utf8'));
const flags = JSON.parse(fs.readFileSync('data/flags.json', 'utf8'));
const faqHref = FAULT === 'broken-link' ? `${BASE}faqs/` : `${BASE}faq/`;
const contactLink = FAULT === 'route-removed' ? '' : `<a href="${BASE}contact/">Contact</a>`;
// Built at run time so that no file in the repository contains the pattern itself.
const planted = FAULT === 'leaked-key' ? `\n<!-- ${'AKIA' + 'IOSFODNN7' + 'EXAMPLE'} -->` : '';

const layout = (title, body) => `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="x-build" content="${esc(SHA)}">
<title>${esc(title)} · Petstore</title>
<link rel="stylesheet" href="${BASE}style.css">
</head>
<body>
<header><a href="${BASE}" id="home">Petstore</a><nav><a href="${BASE}">Pets</a><a href="${faqHref}">FAQ</a>${contactLink}</nav></header>
<main>
${body}
<table id="agent-log" hidden><caption>What an agent did on this page</caption><thead><tr><th scope="col">Tool</th><th scope="col">Result</th><th scope="col">Outcome</th></tr></thead><tbody></tbody></table>
</main>${planted}
<footer>build <code id="build">${esc(SHA)}</code></footer>
<script src="${BASE}app.js"></script>
</body>
</html>
`;

const card = (pet) => `<li class="pet" data-species="${esc(pet.species)}"><a href="${BASE}pets/${esc(pet.id)}/">${esc(pet.name)}</a><span>${esc(pet.species)}, ${ageText(pet.age)}</span></li>`;
const species = speciesOf(pets);
const listPage = layout('Pets', `<h1>Find a pet</h1>
<div id="filters" role="group" aria-label="Species"><button type="button" data-filter="all" aria-pressed="true">All</button>${species.map((name) => `<button type="button" data-filter="${esc(name)}" aria-pressed="false">${esc(name)}</button>`).join('')}</div>
<ul id="pets">${searchPets(pets).map(card).join('\n')}</ul>`);

const petPage = (pet) => layout(pet.name, `<h1 id="pet-name">${esc(pet.name)}</h1>
<p>${esc(pet.species)}, ${ageText(pet.age)}</p>
${FAULT === 'adopt-missing' ? '' : `<button type="button" id="adopt">Adopt ${esc(pet.name)}</button>`}
<form id="adopt-form" hidden novalidate data-id="${esc(pet.id)}" data-pet="${esc(pet.name)}">
${FAULT === 'unlabelled-input' ? '' : '<label for="adopter">Your name</label>'}<input id="adopter" name="adopter" autocomplete="name">
<p id="adopt-error" class="error" hidden>Enter your name.</p>
<button type="submit">Send request</button>
</form>
<div id="adopt-confirm" role="alert" hidden><p></p><button type="button" data-confirm="yes">Confirm</button> <button type="button" data-confirm="no">Cancel</button></div>
<p id="adopted" hidden></p>`);

const pages = {
  '': listPage,
  'pets/': listPage,
  'faq/': layout('FAQ', `<h1>Questions</h1>
<details><summary>How does adoption work?</summary><p>Send a request from a pet's page; we reply within two days.</p></details>
<details><summary>Is there a fee?</summary><p>No. This store is a test fixture.</p></details>`),
  'contact/': layout('Contact', `<h1>Contact us</h1>
<form id="contact-form" novalidate>
<label for="contact-name">Name</label><input id="contact-name" name="name" autocomplete="name">
<label for="contact-message">Message</label><textarea id="contact-message" name="message"></textarea>
<p id="contact-error" class="error" hidden>Enter your name and a message.</p>
<button type="submit">Send</button>
</form>
<p id="contact-thanks" hidden>Thanks, we'll be in touch.</p>`),
};
for (const pet of pets) pages[`pets/${pet.id}/`] = petPage(pet);
if (FAULT === 'route-removed') delete pages['contact/'];

fs.rmSync(OUT, { recursive: true, force: true });
for (const [route, html] of Object.entries(pages)) {
  fs.mkdirSync(path.join(OUT, route), { recursive: true });
  fs.writeFileSync(path.join(OUT, route, 'index.html'), html);
}
fs.writeFileSync(path.join(OUT, '404.html'), layout('Not found', `<h1 id="not-found">No such page</h1><p><a href="${BASE}">Back to the pets</a></p>`));
fs.copyFileSync('site/style.css', path.join(OUT, 'style.css'));
// What the page's script is given: where the site is served, the flags, and the catalogue in the words the
// pages use. searchPets is written out from lib/pets.mjs so the page runs the function the tests run.
const store = `const STORE = ${JSON.stringify({ base: BASE, flags, pets: pets.map(petView) })};\n${searchPets}\n`;
const source = fs.readFileSync('site/app.js', 'utf8');
const appJs = FAULT === 'tool-renamed' ? source.replace("tool('get_pet'", "tool('pet_details'")
  : FAULT === 'stale-visible-form' ? source.replace('adopter.value = name;', 'adopter.dataset.name = name;')
  : FAULT === 'submit-always-registered' ? source.replace('const canSubmit = () => ', 'const canSubmit = () => true || ')
  : source;
const scriptPrefix = FAULT === 'js-error' ? 'throw new Error("planted fault js-error");\n' : FAULT === 'js-syntax' ? 'function (\n' : '';
// Seven tools registered the way the store registers its own, one more than contract.json allows.
const plantedTools = `\n{ const tool = (name) => document.modelContext?.registerTool({ name, description: 'planted', inputSchema: { type: 'object' }, execute: async () => '' }); ${Array.from({ length: 7 }, (_, i) => `tool('planted_${i + 1}');`).join(' ')} }\n`;
const scriptSuffix = FAULT === 'bloat' ? `\n/* ${'x'.repeat(20000)} */\n` : FAULT === 'tool-count-over' ? plantedTools : '';
fs.writeFileSync(path.join(OUT, 'app.js'), scriptPrefix + store + appJs + scriptSuffix);
const servedSha = DEPLOY && FAULT === 'wrong-sha' ? '0000000000000000000000000000000000000000' : SHA;
fs.writeFileSync(path.join(OUT, 'version.json'), JSON.stringify({ sha: servedSha }) + '\n');
fs.writeFileSync(path.join(OUT, 'health.json'), JSON.stringify(FAULT === 'field-renamed' ? { state: 'ok', sha: servedSha } : { status: 'ok', sha: servedSha }) + '\n');
fs.writeFileSync(path.join(OUT, '.nojekyll'), '');
console.log(`build: ${Object.keys(pages).length} routes -> ${OUT} (sha ${SHA}, base ${BASE}${FAULT ? `, fault ${FAULT}` : ''})`);
