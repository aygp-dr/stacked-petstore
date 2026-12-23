import fs from 'node:fs';
import { test, expect } from '@playwright/test';
import { withRegistry, listTools, toolNames, callTool } from './registry.mjs';

// A developer check, run by `npm run check:tools` and by nothing else. The registry is a stand-in
// (registry.mjs): passing here says the store's code agrees with the stand-in, not that it works in a browser.
// The tools this check expects the store to offer; nothing in the gate reads this file.
const promised = JSON.parse(fs.readFileSync(new URL('./expected.json', import.meta.url), 'utf8'));
const pageErrors = [];
test.beforeEach(({ page }) => { pageErrors.length = 0; page.on('pageerror', (error) => pageErrors.push(error.message)); });
test.afterEach(() => { expect(pageErrors, 'uncaught errors in the page').toEqual([]); });

// The flag is on in the build (data/flags.json), so a page is opened as anyone would open it.
const visit = (page, route) => page.goto(route);
const ROUTES = ['./', 'pets/', 'pets/biscuit/', 'faq/', 'contact/'];

test('the flag is on in the build: a browser with a tool registry is offered tools on every page', async ({ page }) => {
  expect(JSON.parse(fs.readFileSync(new URL('../data/flags.json', import.meta.url), 'utf8'))).toEqual({ webmcp: true });
  await withRegistry(page);
  for (const route of ROUTES) {
    await page.goto(route);
    expect((await toolNames(page)).length, `tools offered at ${route}`).toBeGreaterThan(0);
  }
});

test('a browser without a tool registry gets the same pages and no log', async ({ page }) => {
  await page.goto('pets/biscuit/');
  await expect(page.locator('#agent-log')).toBeHidden();
  await expect(page.locator('#adopt-confirm')).toBeHidden();
});

test('no page offers a tool this check does not expect', async ({ page }) => {
  await withRegistry(page);
  for (const route of ROUTES) {
    await visit(page, route);
    const offered = await toolNames(page);
    expect(offered.length, `tools offered at ${route}`).toBeLessThanOrEqual(promised.max);
    expect(promised.names, `tools offered at ${route}`).toEqual(expect.arrayContaining(offered));
  }
});

test('every page offers the catalogue tools, read-only and marked as untrusted content', async ({ page }) => {
  await withRegistry(page);
  for (const route of ROUTES) {
    await visit(page, route);
    const tools = (await listTools(page)).filter((tool) => ['search_pets', 'get_pet'].includes(tool.name));
    expect(tools.map((tool) => tool.name), `catalogue tools at ${route}`).toEqual(['get_pet', 'search_pets']);
    for (const tool of tools) expect(tool.annotations, tool.name).toEqual({ readOnlyHint: true, untrustedContentHint: true, consequentialHint: false });
  }
});

test('search_pets answers with the pets the page shows, in the page\'s words', async ({ page }) => {
  await withRegistry(page);
  await visit(page, 'pets/');
  const all = await callTool(page, 'search_pets', {});
  expect(all.untrusted).toBe(true);
  const shown = await page.locator('#pets .pet').evaluateAll((cards) => cards.map((card) => `${card.querySelector('a').textContent}: ${card.querySelector('span').textContent}`));
  expect(all.pets.map((pet) => `${pet.name}: ${pet.species}, ${pet.age}`)).toEqual(shown);

  // The species filter a person clicks and the tool an agent calls agree.
  await page.getByRole('button', { name: 'cat', exact: true }).click();
  const visible = await page.locator('#pets .pet:visible a').allTextContents();
  expect(visible).toHaveLength(3);
  expect((await callTool(page, 'search_pets', { species: 'cat' })).pets.map((pet) => pet.name)).toEqual(visible);

  expect((await callTool(page, 'search_pets', { query: 'wobbles' })).pets.map((pet) => pet.id)).toEqual(['captain']);
  expect(await callTool(page, 'search_pets', { species: 'dog', query: 'no such name' })).toEqual({ untrusted: true, pets: [] });
});

test('get_pet returns one pet and the page to adopt it from; an unknown id is refused', async ({ page }) => {
  await withRegistry(page);
  await visit(page, 'faq/');
  expect(await callTool(page, 'get_pet', { id: 'no-such-pet' })).toEqual({ error: 'no pet has the id no-such-pet' });
  const found = await callTool(page, 'get_pet', { id: 'miso' });
  expect(found).toEqual({ untrusted: true, pet: { id: 'miso', name: 'Miso', species: 'cat', age: '5 years' }, page: expect.stringMatching(/\/pets\/miso\/$/) });
  await page.goto(found.page);
  await expect(page.locator('#pet-name')).toHaveText(found.pet.name);
});

test('a pet\'s page also offers get_adoption_request, read-only; other pages do not', async ({ page }) => {
  await withRegistry(page);
  await visit(page, 'pets/');
  expect(await toolNames(page)).not.toContain('get_adoption_request');
  await visit(page, 'pets/biscuit/');
  const tool = (await listTools(page)).find((offered) => offered.name === 'get_adoption_request');
  expect(tool.annotations).toEqual({ readOnlyHint: true, untrustedContentHint: false, consequentialHint: false });
});

test('get_adoption_request reads the form the person sees, at every step of their journey', async ({ page }) => {
  await withRegistry(page);
  await visit(page, 'pets/biscuit/');
  expect(await callTool(page, 'get_adoption_request', {})).toEqual({ pet: 'biscuit', name: '', open: false, sent: false });
  await page.locator('#adopt').click();
  expect(await callTool(page, 'get_adoption_request', {})).toEqual({ pet: 'biscuit', name: '', open: true, sent: false });
  await page.getByLabel('Your name').fill('  Sam ');
  expect(await callTool(page, 'get_adoption_request', {})).toEqual({ pet: 'biscuit', name: 'Sam', open: true, sent: false });
  await page.getByRole('button', { name: 'Send request' }).click();
  await expect(page.locator('#adopted')).toHaveText('Request sent for Biscuit, Sam.');
  expect(await callTool(page, 'get_adoption_request', {})).toEqual({ pet: 'biscuit', name: 'Sam', open: false, sent: true });
});

test('set_adoption_request fills in the form the person sees, and the person can send it', async ({ page }) => {
  await withRegistry(page);
  await visit(page, 'pets/biscuit/');
  const tool = (await listTools(page)).find((offered) => offered.name === 'set_adoption_request');
  expect(tool.annotations).toEqual({ readOnlyHint: false, untrustedContentHint: false, consequentialHint: false });
  expect(tool.inputSchema.required).toEqual(['pet', 'name']);

  expect(await callTool(page, 'set_adoption_request', { pet: 'biscuit', name: ' Sam ' })).toEqual({ changed: true, request: { pet: 'biscuit', name: 'Sam', open: true, sent: false } });
  // What the tool set is what the page shows: the form is open and its field holds the name.
  await expect(page.locator('#adopt-form')).toBeVisible();
  await expect(page.getByLabel('Your name')).toHaveValue('Sam');
  await expect(page.locator('#adopted')).toBeHidden();
  // The person carries on with the page's own button.
  await page.getByRole('button', { name: 'Send request' }).click();
  await expect(page.locator('#adopted')).toHaveText('Request sent for Biscuit, Sam.');
});

test('the same request again changes nothing; a different one replaces it whole', async ({ page }) => {
  await withRegistry(page);
  await visit(page, 'pets/miso/');
  await page.evaluate(() => { window.heard = 0; document.getElementById('adopter').addEventListener('input', () => { window.heard += 1; }); });
  const request = { pet: 'miso', name: 'Sam' };
  expect((await callTool(page, 'set_adoption_request', request)).changed).toBe(true);
  expect(await callTool(page, 'set_adoption_request', request)).toEqual({ changed: false, request: { ...request, open: true, sent: false } });
  expect(await callTool(page, 'set_adoption_request', request)).toEqual({ changed: false, request: { ...request, open: true, sent: false } });
  // The page was told once, as it would be told of a person's typing; the repeats told it nothing.
  expect(await page.evaluate(() => window.heard)).toBe(1);

  // A person edits the field; the agent's next full request replaces what is there.
  await page.getByLabel('Your name').fill('Sam and Alex');
  expect(await callTool(page, 'get_adoption_request', {})).toEqual({ pet: 'miso', name: 'Sam and Alex', open: true, sent: false });
  expect(await callTool(page, 'set_adoption_request', { pet: 'miso', name: 'Alex' })).toEqual({ changed: true, request: { pet: 'miso', name: 'Alex', open: true, sent: false } });
  await expect(page.getByLabel('Your name')).toHaveValue('Alex');
});

test('a request for another pet, without a name, or after sending is refused and changes nothing', async ({ page }) => {
  await withRegistry(page);
  await visit(page, 'pets/biscuit/');
  expect(await callTool(page, 'set_adoption_request', { pet: 'miso', name: 'Sam' })).toEqual({ error: 'this page is for biscuit' });
  expect(await callTool(page, 'set_adoption_request', { pet: 'biscuit' })).toEqual({ error: 'name must be text' });
  await expect(page.locator('#adopt-form')).toBeHidden();
  expect(await callTool(page, 'get_adoption_request', {})).toEqual({ pet: 'biscuit', name: '', open: false, sent: false });

  await callTool(page, 'set_adoption_request', { pet: 'biscuit', name: 'Sam' });
  await page.getByRole('button', { name: 'Send request' }).click();
  expect(await callTool(page, 'set_adoption_request', { pet: 'biscuit', name: 'Alex' })).toEqual({ error: 'the request was already sent' });
  await expect(page.locator('#adopted')).toHaveText('Request sent for Biscuit, Sam.');
});

test('submit_adoption is offered only while there is a request that could be sent', async ({ page }) => {
  await withRegistry(page);
  await visit(page, 'pets/biscuit/');
  expect(await toolNames(page), 'before the form is open').not.toContain('submit_adoption');
  await page.locator('#adopt').click();
  expect(await toolNames(page), 'open, no name').not.toContain('submit_adoption');
  await page.getByLabel('Your name').fill('Sam');
  const tool = (await listTools(page)).find((offered) => offered.name === 'submit_adoption');
  expect(tool?.annotations, 'open, with a name').toEqual({ readOnlyHint: false, untrustedContentHint: false, consequentialHint: true });
  await page.getByLabel('Your name').fill('  ');
  expect(await toolNames(page), 'the name was cleared').not.toContain('submit_adoption');

  // The agent's own way in: a whole request makes the form valid, an empty name makes it invalid again.
  await callTool(page, 'set_adoption_request', { pet: 'biscuit', name: 'Sam' });
  expect(await toolNames(page), 'set by the agent').toContain('submit_adoption');
  await callTool(page, 'set_adoption_request', { pet: 'biscuit', name: '' });
  expect(await toolNames(page), 'cleared by the agent').not.toContain('submit_adoption');
  await callTool(page, 'set_adoption_request', { pet: 'biscuit', name: 'Sam' });
  await page.getByRole('button', { name: 'Send request' }).click();
  await expect(page.locator('#adopted')).toHaveText('Request sent for Biscuit, Sam.');
  expect(await toolNames(page), 'after sending').not.toContain('submit_adoption');
});

test('submit_adoption asks the person; no tool call, and no click made by script, sends the request', async ({ page }) => {
  await withRegistry(page);
  await visit(page, 'pets/biscuit/');
  const box = page.locator('#adopt-confirm');
  await callTool(page, 'set_adoption_request', { pet: 'biscuit', name: 'Sam' });
  await expect(box).toBeHidden();

  const first = callTool(page, 'submit_adoption', {});
  await expect(box.locator('p')).toHaveText('Send the request for Biscuit as Sam?');
  await expect(page.locator('#adopted')).toBeHidden();
  // Every tool the agent has, with the request waiting: none of them confirms.
  expect(await toolNames(page)).toEqual([...promised.names].sort());
  expect(promised.names.filter((name) => /confirm/i.test(name))).toEqual([]);
  // Asking again answers the first call "not sent" and asks the person again.
  const second = callTool(page, 'submit_adoption', {});
  expect(await first).toEqual({ sent: false });
  await expect(box).toBeVisible();
  await expect(page.locator('#adopted')).toBeHidden();
  // A click on Confirm made by a script in the page is not a person's click.
  await page.evaluate(() => document.querySelector('#adopt-confirm [data-confirm="yes"]').click());
  await expect(box).toBeVisible();
  await expect(page.locator('#adopted')).toBeHidden();
  expect(await callTool(page, 'get_adoption_request', {})).toEqual({ pet: 'biscuit', name: 'Sam', open: true, sent: false });

  // The person presses the page's own Confirm.
  await box.getByRole('button', { name: 'Confirm' }).click();
  expect(await second).toEqual({ sent: true });
  await expect(page.locator('#adopted')).toHaveText('Request sent for Biscuit, Sam.');
  await expect(box).toBeHidden();
  expect(await toolNames(page)).not.toContain('submit_adoption');
});

test('the person can decline, change the name, or send it themselves, and the waiting call is told which', async ({ page }) => {
  await withRegistry(page);
  await visit(page, 'pets/miso/');
  const box = page.locator('#adopt-confirm');
  await callTool(page, 'set_adoption_request', { pet: 'miso', name: 'Sam' });

  const declined = callTool(page, 'submit_adoption', {});
  await box.getByRole('button', { name: 'Cancel' }).click();
  expect(await declined).toEqual({ sent: false });
  await expect(box).toBeHidden();
  await expect(page.locator('#adopted')).toBeHidden();
  await expect(page.getByLabel('Your name')).toHaveValue('Sam');

  // The person edits the name while a call waits: what they were asked about is no longer the request.
  const overtaken = callTool(page, 'submit_adoption', {});
  await expect(box).toBeVisible();
  await page.getByLabel('Your name').fill('Sam and Alex');
  expect(await overtaken).toEqual({ sent: false });
  await expect(box).toBeHidden();

  // The person sends it with the form's own button while a call waits: it was sent, and the call says so.
  const answered = callTool(page, 'submit_adoption', {});
  await expect(box.locator('p')).toHaveText('Send the request for Miso as Sam and Alex?');
  await page.getByRole('button', { name: 'Send request' }).click();
  expect(await answered).toEqual({ sent: true });
  await expect(page.locator('#adopted')).toHaveText('Request sent for Miso, Sam and Alex.');
  await expect(box).toBeHidden();
});

test('every tool call is written on the page: the tool, what it answered, and how it ended', async ({ page }) => {
  await withRegistry(page);
  await visit(page, 'pets/biscuit/');
  const log = page.locator('#agent-log');
  const rows = () => log.locator('tbody tr').evaluateAll((all) => all.map((row) => [...row.cells].map((cell) => cell.textContent)));
  await expect(log).toBeHidden();
  expect(await rows()).toEqual([]);

  const parrots = await callTool(page, 'search_pets', { species: 'parrot' });
  await expect(log).toBeVisible();
  await callTool(page, 'get_pet', { id: 'no-such-pet' });
  const set = await callTool(page, 'set_adoption_request', { pet: 'biscuit', name: 'Sam' });
  const declined = callTool(page, 'submit_adoption', {});
  await page.locator('#adopt-confirm').getByRole('button', { name: 'Cancel' }).click();
  await declined;
  const confirmed = callTool(page, 'submit_adoption', {});
  await page.locator('#adopt-confirm').getByRole('button', { name: 'Confirm' }).click();
  await confirmed;

  expect(await rows()).toEqual([
    ['search_pets', JSON.stringify(parrots), 'ok'],
    ['get_pet', '{"error":"no pet has the id no-such-pet"}', 'refused'],
    ['set_adoption_request', JSON.stringify(set), 'ok'],
    ['submit_adoption', '{"sent":false}', 'not sent'],
    ['submit_adoption', '{"sent":true}', 'ok'],
  ]);
  // A call is logged when it is answered, so a call that is still waiting for the person is not there yet.
  await expect(log.locator('caption')).toHaveText('What an agent did on this page');
});

test('the tools and their log make no network request', async ({ page }) => {
  await withRegistry(page);
  await visit(page, 'pets/biscuit/');
  const requests = [];
  page.on('request', (request) => requests.push(request.url()));
  await callTool(page, 'search_pets', {});
  await callTool(page, 'get_pet', { id: 'miso' });
  await callTool(page, 'get_adoption_request', {});
  await callTool(page, 'set_adoption_request', { pet: 'biscuit', name: 'Sam' });
  const asked = callTool(page, 'submit_adoption', {});
  await page.locator('#adopt-confirm').getByRole('button', { name: 'Confirm' }).click();
  expect(await asked).toEqual({ sent: true });
  await expect(page.locator('#agent-log tbody tr')).toHaveCount(5);
  expect(requests).toEqual([]);
});

test('an agent is offered exactly the tools this check expects', async ({ page }) => {
  await withRegistry(page);
  await visit(page, 'pets/biscuit/');
  await callTool(page, 'set_adoption_request', { pet: 'biscuit', name: 'Sam' });
  expect(await toolNames(page)).toEqual([...promised.names].sort());
});

test('the stand-in registry lists what a page registers and runs it', async ({ page }) => {
  await withRegistry(page);
  await page.goto('./');
  const before = await toolNames(page);
  await page.evaluate(async () => {
    const tool = (name, annotations) => ({ name, description: `test tool ${name}`, inputSchema: { type: 'object', properties: { text: { type: 'string' } } }, annotations, execute: async ({ text }, { signal }) => ({ name, text, aborted: signal.aborted }) });
    window.lifetime = new AbortController();
    await document.modelContext.registerTool(tool('zz_test_echo', { readOnlyHint: true }), { signal: window.lifetime.signal });
    await document.modelContext.registerTool(tool('aa_test_echo'));
  });
  const tools = await listTools(page);
  expect(tools.map((tool) => tool.name)).toEqual([...before, 'aa_test_echo', 'zz_test_echo'].sort());
  expect(tools.find((tool) => tool.name === 'zz_test_echo')).toEqual({
    name: 'zz_test_echo', description: 'test tool zz_test_echo', inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
    annotations: { readOnlyHint: true, untrustedContentHint: false, consequentialHint: false },
  });
  expect(await callTool(page, 'zz_test_echo', { text: 'hello' })).toEqual({ name: 'zz_test_echo', text: 'hello', aborted: false });

  // Aborting the signal given at registration takes the tool away; the other stays.
  await page.evaluate(() => window.lifetime.abort());
  expect(await toolNames(page)).toEqual([...before, 'aa_test_echo'].sort());
  await expect(callTool(page, 'zz_test_echo', {})).rejects.toThrow(/does not offer zz_test_echo/);
});

test('the stand-in registry refuses a second tool under one name, and a name that is not one', async ({ page }) => {
  await withRegistry(page);
  await page.goto('./');
  const refusals = await page.evaluate(async () => {
    const tool = (name) => ({ name, description: 'test tool', inputSchema: { type: 'object' }, execute: async () => 'ran' });
    const outcome = (promise) => promise.then(() => 'registered', (error) => error.name);
    return [
      await outcome(document.modelContext.registerTool(tool('test_once'))),
      await outcome(document.modelContext.registerTool(tool('test_once'))),
      await outcome(document.modelContext.registerTool(tool('not a name'))),
      await outcome(document.modelContext.registerTool(tool(''))),
      await outcome(document.modelContext.registerTool({ name: 'test_no_execute', description: 'test tool' })),
    ];
  });
  expect(refusals).toEqual(['registered', 'InvalidStateError', 'InvalidStateError', 'InvalidStateError', 'InvalidStateError']);
});
