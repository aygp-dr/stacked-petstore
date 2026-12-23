import { test, expect } from '@playwright/test';

// The journeys in store.spec.mjs run once for each state of the agent-tools flag (playwright.config.mjs).
// This checks that the two runs really are against two builds, one in each state: the served script says
// which it is. It says nothing about the tools themselves.
test('the build these journeys run against has the flag in the state this run is for', async ({ request }, testInfo) => {
  const response = await request.get('app.js');
  expect(response.status()).toBe(200);
  expect(await response.text()).toContain(`"flags":{"webmcp":${testInfo.project.metadata.flag === 'on'}}`);
});
