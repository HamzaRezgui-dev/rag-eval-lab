import { expect, test } from '@playwright/test';
import { QID } from './support/helpers';

// Error paths against a stack broken on purpose by the caller (never mocked). Only the
// test of the chosen fault runs (E2E_FAULT, see playwright.config.ts):
//   @ml-down:  `docker compose stop ml`. The api cannot reach ml: retryable 503.
//   @no-index: the bge HNSW index renamed away in db. ml answers 422
//              config_unavailable for dense and hybrid (permanent): no retry offered,
//              fts still works.
// Restore the stack afterwards (start ml / rename the index back). Commands: playwright.config.ts.

test('ml down: search says retry, the Retry button keeps the question @ml-down', async ({
  page,
  request,
}) => {
  const health = await request.get('/api/health');
  expect((await health.json()).deps.ml).toBe('down');

  await page.goto(`/search?qid=${QID}`);
  // The question comes from the api and the database, so it still loads.
  await expect(page.getByTestId('picked')).toContainText('Delmer Daves');
  // The app's error banner (role=alert). Next.js also renders a role=alert route announcer.
  const alert = page.getByTestId('error');
  await expect(alert).toHaveAttribute('role', 'alert');
  await expect(alert).toHaveText(/^Search is temporarily unavailable\. Retry in 5 s\./);
  const retry = alert.getByRole('button', { name: 'Retry' });
  await retry.click();
  await expect(page.getByTestId('error')).toContainText('Search is temporarily unavailable.');
  await expect(page.getByTestId('result')).toHaveCount(0);

  // The Eval lab reads stored runs only: it keeps working without ml.
  await page
    .getByRole('navigation', { name: 'Main' })
    .getByRole('link', { name: 'Eval lab' })
    .click();
  await expect(page.getByTestId('runs-table').or(page.getByTestId('runs-empty'))).toBeVisible();
  await expect(page.getByTestId('error')).toHaveCount(0);
});

test('no vector index: dense is "not served", no retry; fts still answers @no-index', async ({
  page,
  request,
}) => {
  const res = await request.post('/api/search', {
    headers: { 'content-type': 'application/json' },
    data: { question: 'Who directed Alien?', config: 'hybrid' },
  });
  expect(res.status()).toBe(422);
  expect(res.headers()['retry-after']).toBeUndefined();
  expect((await res.json()).code).toBe('config_unavailable');

  await page.goto(`/search?qid=${QID}`);
  // The app's error banner (role=alert). Next.js also renders a role=alert route announcer.
  const alert = page.getByTestId('error');
  await expect(alert).toHaveAttribute('role', 'alert');
  await expect(alert).toHaveText('This retrieval config is not served by this deployment.');
  await expect(alert.getByRole('button', { name: 'Retry' })).toHaveCount(0);

  await page.getByRole('combobox', { name: /^Retrieval/ }).selectOption('fts');
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await expect(page.getByTestId('meta')).toContainText('config fts - gold found: 1/2');
  await expect(page.getByTestId('error')).toHaveCount(0);
});
