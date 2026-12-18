import { test, expect } from '@playwright/test';

const sha = process.env.BUILD_SHA || 'dev';
const pageErrors = [];
test.beforeEach(({ page }) => { pageErrors.length = 0; page.on('pageerror', (error) => pageErrors.push(error.message)); });
test.afterEach(() => { expect(pageErrors, 'uncaught errors in the page').toEqual([]); });

test('the list shows all twelve pets and the build', async ({ page }) => {
  await page.goto('./');
  await expect(page.locator('#pets .pet')).toHaveCount(12);
  await expect(page.locator('#build')).toHaveText(sha);
});

test('filtering by species shows only that species', async ({ page }) => {
  await page.goto('pets/');
  await page.getByRole('button', { name: 'cat', exact: true }).click();
  await expect(page.locator('#pets .pet:visible')).toHaveCount(3);
  await page.getByRole('button', { name: 'All' }).click();
  await expect(page.locator('#pets .pet:visible')).toHaveCount(12);
});

test('a pet can be adopted from its page', async ({ page }) => {
  await page.goto('./');
  await page.getByRole('link', { name: 'Biscuit' }).click();
  await expect(page.locator('#pet-name')).toHaveText('Biscuit');
  await page.locator('#adopt').click();
  await page.getByLabel('Your name').fill('Sam');
  await page.getByRole('button', { name: 'Send request' }).click();
  await expect(page.locator('#adopted')).toHaveText('Request sent for Biscuit, Sam.');
});

test('an adoption request needs a name', async ({ page }) => {
  await page.goto('pets/miso/');
  await page.locator('#adopt').click();
  await page.getByRole('button', { name: 'Send request' }).click();
  await expect(page.locator('#adopt-error')).toBeVisible();
  await expect(page.locator('#adopted')).toBeHidden();
});

test('the contact form thanks you', async ({ page }) => {
  await page.goto('contact/');
  await page.getByLabel('Name').fill('Sam');
  await page.getByLabel('Message').fill('Is Olive still here?');
  await page.getByRole('button', { name: 'Send' }).click();
  await expect(page.locator('#contact-thanks')).toBeVisible();
});

test('every nav link opens a page', async ({ page }) => {
  await page.goto('./');
  for (const name of ['FAQ', 'Contact', 'Pets']) {
    await page.getByRole('navigation').getByRole('link', { name }).click();
    await expect(page.locator('#not-found')).toHaveCount(0);
  }
});

test('an unknown pet is a 404', async ({ page }) => {
  const response = await page.goto('pets/no-such-pet/');
  expect(response.status()).toBe(404);
  await expect(page.locator('#not-found')).toBeVisible();
});
