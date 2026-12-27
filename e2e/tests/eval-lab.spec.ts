import { expect, test } from '@playwright/test';
import { DENSE, HYBRID, QID, mockRuns } from './support/mock-runs';

// Plan M3 journeys "compare two runs" and "open a missed question", in a real browser
// through the real Next.js server, with /api/runs* mocked (support/mock-runs.ts). The same
// journeys on real stored runs are in real-runs.spec.ts (project `real-runs`); this file
// keeps the UI covered on stacks without runs.

test('compare two runs from the Eval lab table', async ({ page }) => {
  await mockRuns(page);
  await page.goto('/eval');
  await expect(page.getByTestId('run-row')).toHaveCount(3);
  await page.getByRole('checkbox', { name: /Select dense:bge/ }).check();
  await page.getByRole('checkbox', { name: /Select hybrid/ }).check();
  await page.getByTestId('compare-link').click();
  await expect(page).toHaveURL(new RegExp(`/eval/compare\\?ids=${DENSE},${HYBRID}$`));
  await expect(page.getByTestId('compare-overall')).toContainText('−0.250');
  await expect(page.getByTestId('compare-bridge')).toBeVisible();
  await expect(page.getByTestId('compare-comparison')).toBeVisible();
});

test('open a missed question from the failure explorer in the search page', async ({ page }) => {
  await mockRuns(page);
  await page.goto('/eval');
  await page.getByRole('link', { name: /Failures of dense:bge/ }).click();
  await expect(page).toHaveURL(new RegExp(`/eval/runs/${DENSE}$`));
  const card = page.getByTestId('question-card');
  await expect(card).toHaveCount(1);
  await expect(card.getByTestId('gold-rank')).toHaveText(['rank 2', 'not in the top 100']);
  await expect(page.getByTestId('results-license')).toContainText('CC BY-SA 4.0');
  // Not mocked from here: the real api loads the ci-fixture question. The link carries the
  // run's live config (dense, the default, so no config parameter); the picked question
  // shows even if dense search is not ready in a stack without embeddings.
  await card.getByTestId('open-in-search').click();
  await expect(page).toHaveURL(new RegExp(`/search\\?qid=${QID}$`));
  await expect(page.getByTestId('picked')).toContainText('Delmer Daves');
});
