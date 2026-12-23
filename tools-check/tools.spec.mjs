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

test('a browser with a tool registry is offered no tool this check does not expect', async ({ page }) => {
  await withRegistry(page);
  for (const route of ['./', 'pets/biscuit/', 'faq/', 'contact/']) {
    await page.goto(route);
    const offered = await toolNames(page);
    expect(offered.length, `tools offered at ${route}`).toBeLessThanOrEqual(promised.max);
    expect(promised.names, `tools offered at ${route}`).toEqual(expect.arrayContaining(offered));
  }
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
