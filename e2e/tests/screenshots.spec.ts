import { expect, test } from '@playwright/test';
import { QID, latestRuns, missedItems, requireRun } from './support/helpers';

// Clean captures of the main pages on real data, for the README (project `screenshots`,
// E2E_SCREENSHOTS=1, files written to SCREENSHOT_DIR). Needs the real-runs seed.
const DIR = process.env.SCREENSHOT_DIR ?? 'screenshots';
const SUBSET = process.env.E2E_EVAL_RUNS ?? 'ci';
test.use({ viewport: { width: 1280, height: 900 } });

test('capture search, Eval lab, compare and failure explorer', async ({ page, request }) => {
  const runs = await latestRuns(request, SUBSET);
  const dense = requireRun(runs, 'dense:bge', 'exact');
  const fts = requireRun(runs, 'fts', 'fts');

  await page.goto(`/search?qid=${QID}&config=hybrid`);
  await expect(page.getByTestId('meta')).toContainText('gold found: 2/2');
  await page.screenshot({ path: `${DIR}/search-hybrid.png` });

  await page.goto(`/eval?subset=${SUBSET}`);
  await expect(page.getByTestId('run-row')).toHaveCount(runs.length);
  await page.screenshot({ path: `${DIR}/eval-lab.png` });

  await page.goto(`/eval/compare?ids=${dense.id},${fts.id}`);
  await expect(page.getByTestId('compare-comparison')).toBeVisible();
  await page.screenshot({ path: `${DIR}/compare.png`, fullPage: true });

  const { items } = await missedItems(request, dense.id, 'one', 10);
  await page.goto(`/eval/runs/${dense.id}`);
  await expect(page.getByTestId('question-card').first()).toContainText(items[0].question);
  await page
    .getByTestId('question-card')
    .first()
    .screenshot({ path: `${DIR}/failure-card.png` });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/search?qid=${QID}`);
  await expect(page.getByTestId('meta')).toContainText('gold found: 2/2');
  await page.screenshot({ path: `${DIR}/search-390.png` });
});
