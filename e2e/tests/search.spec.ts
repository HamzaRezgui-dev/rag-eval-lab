import { expect, test, type Page } from '@playwright/test';
import { QID, expectNoPageOverflow, tabTo } from './support/helpers';

// Search journeys on real data: the ci fixture ingested and embedded with bge, real api
// and real ml-serve (fts, dense on HNSW, hybrid). No mocks. The api allows 30 searches per
// minute per client and the whole run shares one client IP, so each test searches as
// little as it can (about 11 searches in this file).

const retrieval = (page: Page) => page.getByRole('combobox', { name: /^Retrieval/ });
const kSelect = (page: Page) => page.getByTestId('k');
const goldResults = (page: Page) => page.locator('[data-testid="result"][data-gold="true"]');
const stages = (page: Page) => page.getByTestId('timings').locator('[data-stage]');

test('dense is the default; hybrid and fts re-run the same question with their own scores', async ({ page }) => {
  await page.goto(`/?qid=${QID}`);
  await expect(retrieval(page)).toHaveValue('dense');
  await expect(page.getByTestId('picked')).toContainText('Delmer Daves');
  await expect(page.getByTestId('meta')).toContainText('10 paragraphs, config dense - gold found: 2/2');
  await expect(goldResults(page).getByTestId('result-title')).toHaveText(['Delmer Daves', 'Jean-Pierre Jeunet']);
  await expect(page.getByTestId('missing-gold')).toHaveCount(0);
  expect(await stages(page).evaluateAll((els) => els.map((e) => e.getAttribute('data-stage')))).toEqual([
    'embed',
    'dense',
    'total',
  ]);
  await expect(page.getByTestId('score-note')).toContainText('cosine');

  await retrieval(page).selectOption('hybrid');
  await expect(page).toHaveURL(new RegExp(`\\?qid=${QID}&config=hybrid$`));
  await expect(page.getByTestId('meta')).toContainText('config hybrid - gold found: 2/2');
  await expect(goldResults(page).getByTestId('result-title')).toHaveText(['Jean-Pierre Jeunet', 'Delmer Daves']);
  expect(await stages(page).evaluateAll((els) => els.map((e) => e.getAttribute('data-stage')))).toEqual([
    'embed',
    'fts',
    'dense',
    'fuse',
    'total',
  ]);
  await expect(page.getByTestId('score-note')).toContainText('RRF score');

  await retrieval(page).selectOption('fts');
  await expect(page).toHaveURL(new RegExp(`\\?qid=${QID}&config=fts$`));
  await expect(page.getByTestId('meta')).toContainText('config fts - gold found: 1/2');
  await expect(goldResults(page).getByTestId('result-title')).toHaveText(['Jean-Pierre Jeunet']);
  await expect(page.getByTestId('missing-gold')).toHaveText('Not in the top 10: Delmer Daves');
  await expect(page.getByTestId('score-note')).toContainText('ts_rank_cd');
});

test('offline-only configs are listed but cannot be picked', async ({ page }) => {
  await page.goto('/');
  for (const name of [/reranker: evaluated offline only/, /granite\): evaluated offline only/]) {
    await expect(retrieval(page).getByRole('option', { name })).toBeDisabled();
  }
});

test('deep link with qid, config and k loads that question with those settings', async ({ page }) => {
  await page.goto(`/?qid=${QID}&config=hybrid&k=5`);
  await expect(retrieval(page)).toHaveValue('hybrid');
  await expect(kSelect(page)).toHaveValue('5');
  await expect(page.getByTestId('result')).toHaveCount(5);
  await expect(page.getByTestId('meta')).toContainText('5 paragraphs, config hybrid - gold found: 2/2');
});

test('a deep link keeps its k in the address bar, so it can be shared again', async ({ page }) => {
  // Known defect (reported in the M3 e2e review): SearchApp's syncUrl() writes only qid and
  // config, so loading /?qid=..&k=5 rewrites the URL without k (and picking another k never
  // adds it). The link the failure explorer builds at k 5 loses its k once opened.
  test.fail(true, 'syncUrl drops k: apps/web/components/SearchApp.tsx syncUrl()');
  await page.goto(`/?qid=${QID}&config=fts&k=5`);
  await expect(page.getByTestId('result')).toHaveCount(5);
  await expect(page).toHaveURL(new RegExp(`\\?qid=${QID}&config=fts&k=5$`), { timeout: 2_000 });
});

test('random question of a type runs a dense search and gets a shareable URL', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('combobox', { name: /^Type/ }).selectOption('comparison');
  await page.getByRole('button', { name: 'Random HotpotQA question' }).click();
  await expect(page.getByTestId('picked')).toContainText('comparison');
  await expect(page.getByTestId('meta')).toContainText('10 paragraphs, config dense - gold found:');
  await expect(page.getByTestId('result')).toHaveCount(10);
  // Dense is the default, so it is not in the URL; the question text never is (PRIV-2).
  expect(page.url()).toMatch(/\/\?qid=[0-9a-f]{24}$/);
  const shown = page.getByRole('button', { name: 'Show gold answer' });
  await shown.click();
  await expect(page.getByRole('button', { name: 'Hide gold answer' })).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByTestId('gold-answer')).not.toBeEmpty();
});

test('keyboard only: skip link, type a question, search, change config', async ({ page }) => {
  await page.goto('/');
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Skip to content' })).toBeFocused();

  const question = page.getByRole('textbox', { name: 'Question' });
  await tabTo(page, question);
  await page.keyboard.type('Are both Delmer Daves and Jean-Pierre Jeunet film directors?');
  await tabTo(page, page.getByRole('button', { name: 'Search', exact: true }));
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('meta')).toContainText('10 paragraphs, config dense');
  // Free text: no gold labels, and nothing about the question in the URL.
  await expect(page.getByTestId('meta')).not.toContainText('gold found');
  expect(new URL(page.url()).search).toBe('');

  // A focused <select> changes value with the arrow keys; the search re-runs.
  await tabTo(page, retrieval(page));
  await page.keyboard.press('ArrowDown');
  await expect(retrieval(page)).toHaveValue('hybrid');
  await expect(page.getByTestId('meta')).toContainText('config hybrid');
  await expect(retrieval(page)).toBeFocused();
});

test.describe('390 px wide (phone)', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('search results fit the width, the controls stay usable', async ({ page }) => {
    await page.goto(`/?qid=${QID}&config=fts`);
    await expect(page.getByTestId('meta')).toContainText('gold found: 1/2');
    await expect(page.getByRole('button', { name: 'Random HotpotQA question' })).toBeInViewport();
    await expect(page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Eval lab' })).toBeVisible();
    await expectNoPageOverflow(page);
    const first = page.getByTestId('result').first();
    const box = await first.boundingBox();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(390);
  });
});
