import { expect, test } from '@playwright/test';

// Known ci-fixture question (see apps/ml/tests/integration/test_ingest_fts.py):
// FTS ranks "Jean-Pierre Jeunet" (gold) at 2 and misses "Delmer Daves" (gold).
// These journeys pin config fts: the default (dense) needs the bge model and embeddings,
// which this CI stack does not fetch.
const QID = '5adde3a45542997545bbbdc2';

test('home page renders with attribution and security headers', async ({ page }) => {
  const res = await page.goto('/');
  expect(res?.status()).toBe(200);
  const headers = res!.headers();
  expect(headers['content-security-policy']).toContain("frame-ancestors 'none'");
  expect(headers['content-security-policy']).toMatch(/script-src 'self' 'nonce-[A-Za-z0-9+/=]+'/);
  expect(headers['strict-transport-security']).toBe('max-age=31536000');
  expect(headers['x-content-type-options']).toBe('nosniff');
  expect(headers['referrer-policy']).toBe('strict-origin-when-cross-origin');
  await expect(page.getByTestId('attribution')).toContainText('CC BY-SA 4.0');
});

test('a dataset question shows gold paragraphs highlighted', async ({ page }) => {
  await page.goto(`/search?qid=${QID}&config=fts`);
  await expect(page.getByTestId('picked')).toContainText('Jean-Pierre Jeunet');
  const gold = page.locator('[data-testid="result"][data-gold="true"]');
  await expect(gold).toHaveCount(1);
  await expect(gold.getByTestId('result-title')).toHaveText('Jean-Pierre Jeunet');
  await expect(gold.getByTestId('gold-badge')).toBeVisible();
  await expect(gold.getByTestId('gold-sentence').first()).toBeVisible();
  await expect(page.getByTestId('missing-gold')).toContainText('Delmer Daves');
  await expect(page.getByTestId('meta')).toContainText('gold found: 1/2');
});

test('random question button runs a search', async ({ page }) => {
  await page.goto('/search');
  await page.getByTestId('config').selectOption('fts');
  await page.getByTestId('type-filter').selectOption('comparison');
  await page.getByTestId('random').click();
  await expect(page.getByTestId('picked')).toContainText('comparison');
  await expect(page.getByTestId('result').first()).toBeVisible();
  expect(page.url()).toMatch(/\?qid=[0-9a-f]{24}&config=fts$/);
});

test('free-text search works and the question never lands in the URL', async ({ page }) => {
  await page.goto('/search');
  await page.getByTestId('config').selectOption('fts');
  const q = 'Which film director was born in San Francisco?';
  await page.getByTestId('question-input').fill(q);
  await page.getByTestId('search').click();
  await expect(page.getByTestId('result').first()).toBeVisible();
  await expect(page.locator('[data-testid="result"][data-gold="true"]')).toHaveCount(0);
  expect(page.url()).not.toContain('San');
  expect(page.url()).not.toContain('director');
});
