import { expect, test } from '@playwright/test';
import { QID, expectNoAxeViolations } from './support/helpers';
import { DENSE, HYBRID, mockRuns } from './support/mock-runs';

// axe-core (WCAG 2.x A and AA rules) on every page, in the default project so CI runs it
// on every push. Search runs on real data; the Eval lab pages use mocked runs here (the
// CI stack stores none) and are checked again on real runs in real-runs.spec.ts.

test('axe: search page, empty and with results', async ({ page }, testInfo) => {
  await page.goto('/search');
  await expect(page.getByRole('button', { name: 'Random HotpotQA question' })).toBeEnabled();
  await expectNoAxeViolations(page, testInfo, 'search-empty');

  await page.goto(`/search?qid=${QID}`);
  await expect(page.getByTestId('meta')).toContainText('gold found: 2/2');
  await page.getByRole('button', { name: 'Show gold answer' }).click();
  await expectNoAxeViolations(page, testInfo, 'search-results');
});

test('axe: Eval lab pages (mocked runs)', async ({ page }, testInfo) => {
  await mockRuns(page);
  await page.goto('/eval');
  await expect(page.getByTestId('run-row')).toHaveCount(3);
  await page.getByText('What the metrics mean').click();
  await expectNoAxeViolations(page, testInfo, 'eval');

  await page.goto(`/eval/compare?ids=${DENSE},${HYBRID}`);
  await expect(page.getByTestId('compare-overall')).toBeVisible();
  await expectNoAxeViolations(page, testInfo, 'compare');

  await page.goto(`/eval/runs/${DENSE}`);
  await expect(page.getByTestId('question-card')).toHaveCount(1);
  await expectNoAxeViolations(page, testInfo, 'failures');
});

test('axe: error state (unknown run id, real api 404)', async ({ page }, testInfo) => {
  await page.goto('/eval/runs/00000000-0000-4000-8000-000000000000');
  await expect(page.getByTestId('run-error')).toContainText('Not found');
  await expectNoAxeViolations(page, testInfo, 'run-not-found');
});
