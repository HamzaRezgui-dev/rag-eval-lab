import { expect, test, type Page } from '@playwright/test';
import {
  expectNoAxeViolations,
  expectNoPageOverflow,
  expectSearchMatchesStored,
  fmt,
  fmtDelta,
  latestRuns,
  missedItems,
  requireRun,
  tabTo,
  type Run,
} from './support/helpers';

// Plan M3 journeys on REAL stored eval runs (project `real-runs`, E2E_EVAL_RUNS=<subset>).
// Seeded by the caller with ml-cli, never through the UI:
//   ml-cli eval retrieval --subset ci --config fts | dense-bge-exact | hybrid-exact
// Expected values come from the api (/api/runs*), so the tests check that the UI shows
// what was stored and that live search agrees with it, not hard-coded metrics.
const SUBSET = process.env.E2E_EVAL_RUNS ?? 'ci';

let runs: Run[];
let dense: Run;
let fts: Run;
let hybrid: Run;

test.beforeAll(async ({ request }) => {
  runs = await latestRuns(request, SUBSET);
  dense = requireRun(runs, 'dense:bge', 'exact');
  fts = requireRun(runs, 'fts', 'fts');
  hybrid = requireRun(runs, 'hybrid', 'exact');
});

const select = (page: Page, label: string) =>
  page.getByRole('checkbox', { name: `Select ${label} for comparison` });
const rowOf = (page: Page, label: string) => page.getByTestId('run-row').filter({ has: select(page, label) });

test('the Eval lab table shows every stored run with its metrics by type', async ({ page }) => {
  await page.goto(`/eval?subset=${SUBSET}`);
  await expect(page.getByTestId('run-row')).toHaveCount(runs.length);
  await expect(page.getByRole('table')).toContainText(`on ${SUBSET}, sorted by overall both-hit@10`);
  for (const [run, label] of [
    [dense, 'dense:bge (exact)'],
    [fts, 'fts (full-text)'],
    [hybrid, 'hybrid (exact)'],
  ] as const) {
    const cells = rowOf(page, label).getByRole('cell');
    for (const [i, group] of (['overall', 'bridge', 'comparison'] as const).entries()) {
      await expect(cells.nth(i + 1)).toContainText(fmt(run.metrics[group]['both_hit@10']));
    }
  }
  // Sorted by the picked metric: the best overall both-hit@10 first (dense on ci).
  await expect(page.getByTestId('run-row').first()).toContainText('dense:bge');
  await expect(page.getByTestId('run-row').last()).toContainText('fts');
  // Group sizes from the stored runs (ci: 100 = 80 bridge + 20 comparison).
  const head = page.getByRole('columnheader');
  await expect(head.filter({ hasText: 'Overall' })).toContainText(`n = ${dense.metrics.overall.n}`);
  await expect(head.filter({ hasText: 'Bridge' })).toContainText(`n = ${dense.metrics.bridge.n}`);

  // Another metric re-sorts and updates the URL.
  await page.getByRole('combobox', { name: /^Metric/ }).selectOption('mrr');
  await expect(page).toHaveURL(new RegExp(`/eval\\?subset=${SUBSET}&metric=mrr$`));
  await expect(rowOf(page, 'fts (full-text)').getByRole('cell').nth(1)).toContainText(fmt(fts.metrics.overall.mrr));
});

test('compare two runs: select dense and fts, read the deltas by type, swap', async ({ page }) => {
  await page.goto(`/eval?subset=${SUBSET}`);
  await select(page, 'dense:bge (exact)').check();
  await expect(page.getByTestId('compare-bar')).toContainText('1 of 2 selected');
  await select(page, 'fts (full-text)').check();
  // Two picked: the others are disabled until one is unchecked.
  await expect(select(page, 'hybrid (exact)')).toBeDisabled();
  await page.getByRole('link', { name: 'Compare A and B' }).click();
  await expect(page).toHaveURL(new RegExp(`/eval/compare\\?ids=${dense.id},${fts.id}$`));

  await expect(page.getByTestId('run-card-A')).toContainText('dense:bge');
  await expect(page.getByTestId('run-card-B')).toContainText('fts');
  await expect(page.getByTestId('corpus-warning')).toHaveCount(0);
  for (const group of ['overall', 'bridge', 'comparison'] as const) {
    const a = dense.metrics[group]['both_hit@10'];
    const b = fts.metrics[group]['both_hit@10'];
    const row = page.getByTestId(`compare-${group}`).getByRole('row', { name: /^both-hit@10 / });
    await expect(row.getByRole('cell')).toHaveText([fmt(a), fmt(b), fmtDelta(b - a)]);
  }
  await expect(page.getByTestId('compare-overall')).toContainText(
    `n = ${dense.metrics.overall.n} (A), ${fts.metrics.overall.n} (B)`,
  );

  await page.getByRole('link', { name: 'Swap A and B' }).click();
  await expect(page).toHaveURL(new RegExp(`ids=${fts.id},${dense.id}$`));
  await expect(page.getByTestId('run-card-A')).toContainText('fts');
  const a = fts.metrics.overall['both_hit@10'];
  const b = dense.metrics.overall['both_hit@10'];
  await expect(
    page.getByTestId('compare-overall').getByRole('row', { name: /^both-hit@10 / }).getByRole('cell'),
  ).toHaveText([fmt(a), fmt(b), fmtDelta(b - a)]);
});

test('open a missed question (dense, missed one, k 10) in the search page', async ({ page, request }) => {
  const stored = await missedItems(request, dense.id, 'one', 10);
  expect(stored.total, 'dense must miss one gold paragraph somewhere on this subset').toBeGreaterThan(0);
  const item = stored.items[0];

  await page.goto(`/eval?subset=${SUBSET}`);
  await page.getByRole('link', { name: 'Failures of dense:bge (exact)' }).click();
  await expect(page).toHaveURL(new RegExp(`/eval/runs/${dense.id}$`));
  // Landing view: missed one gold paragraph at k 10.
  await expect(page.getByRole('combobox', { name: /^Show/ })).toHaveValue('one');
  await expect(page.getByRole('combobox', { name: /^Cutoff k/ })).toHaveValue('10');
  await expect(page.getByTestId('results-count')).toContainText(`${stored.total} matching questions`);
  const card = page.getByTestId('question-card').first();
  await expect(card.getByRole('heading', { level: 3 })).toHaveText(item.question);
  await expect(card).toContainText(`${item.nFound} of ${item.gold.length} gold in the top 10`);

  await card.getByRole('link', { name: 'Open this question in the search page' }).click();
  // dense:bge is the default live config, so the link carries no config and no k (10).
  await expect(page).toHaveURL(new RegExp(`/\\?qid=${item.questionId}$`));
  await expect(page.getByRole('combobox', { name: /^Retrieval/ })).toHaveValue('dense');
  await expect(page.getByTestId('picked')).toContainText(item.questionId);
  await expectSearchMatchesStored(page, item, 10);
});

test('open a missed question (fts, missed both, k 5) in the search page', async ({ page, request }) => {
  const stored = await missedItems(request, fts.id, 'both', 5);
  expect(stored.total).toBeGreaterThan(0);
  const item = stored.items[0];

  await page.goto(`/eval/runs/${fts.id}`);
  await page.getByRole('combobox', { name: /^Show/ }).selectOption('both');
  await page.getByRole('combobox', { name: /^Cutoff k/ }).selectOption('5');
  await expect(page).toHaveURL(new RegExp(`/eval/runs/${fts.id}\\?missed=both&k=5$`));
  await expect(page.getByTestId('results-count')).toContainText(`${stored.total} matching questions`);
  const card = page.getByTestId('question-card').first();
  await expect(card.getByRole('heading', { level: 3 })).toHaveText(item.question);
  await expect(card).toContainText(`0 of ${item.gold.length} gold in the top 5`);
  await expect(card.getByTestId('gold-rank')).toHaveText(
    item.gold.map((g) => (g.rank === null ? 'not in the top 100' : `rank ${g.rank}, outside the top 5`)),
  );

  await card.getByRole('link', { name: 'Open this question in the search page' }).click();
  await expect(page).toHaveURL(new RegExp(`/\\?qid=${item.questionId}&config=fts&k=5$`));
  await expect(page.getByRole('combobox', { name: /^Retrieval/ })).toHaveValue('fts');
  await expect(page.getByTestId('result')).toHaveCount(5);
  await expectSearchMatchesStored(page, item, 5);
});

test('a missed question opened at k 2 shows the same gold status in the search page', async ({ page, request }) => {
  // Known defect (reported): the search page offers k 5/10/20 only, so the explorer's link
  // drops k 1 and 2 (FailureExplorer.tsx searchHref) and the search page shows the top 10:
  // a gold paragraph the card lists as "outside the top 2" shows up as found.
  test.fail(true, 'search page cannot show k < 5: FailureExplorer.tsx searchHref drops k');
  const stored = await missedItems(request, dense.id, 'one', 2);
  const item = stored.items.find((i) => i.gold.every((g) => g.rank !== null && g.rank <= 10));
  expect(item, 'a question missed at 2 but found at 10').toBeDefined();
  await page.goto(`/eval/runs/${dense.id}?missed=one&k=2`);
  const card = page.getByTestId('question-card').filter({ hasText: item!.question });
  await card.getByRole('link', { name: 'Open this question in the search page' }).click();
  await expect(page.getByTestId('picked')).toContainText(item!.questionId);
  await expect(page.getByTestId('meta')).toContainText(`gold found: ${item!.nFound}/${item!.gold.length}`, {
    timeout: 5_000,
  });
});

test('keyboard only through the Eval lab: select two runs, compare, failures, search', async ({ page }) => {
  await page.goto(`/eval?subset=${SUBSET}`);
  await expect(page.getByTestId('run-row')).toHaveCount(runs.length);

  await tabTo(page, select(page, 'dense:bge (exact)'));
  await page.keyboard.press('Space');
  await tabTo(page, select(page, 'hybrid (exact)'));
  await page.keyboard.press('Space');
  await expect(page.getByTestId('compare-bar')).toContainText('A: dense:bge, B: hybrid');
  await tabTo(page, page.getByRole('link', { name: 'Compare A and B' }));
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(`ids=${dense.id},${hybrid.id}$`));

  const failuresB = page.getByRole('link', { name: 'Failures of run B' });
  await expect(failuresB).toBeVisible();
  await tabTo(page, failuresB);
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(`/eval/runs/${hybrid.id}$`));

  const open = page.getByRole('link', { name: 'Open this question in the search page' }).first();
  await expect(open).toBeVisible();
  await tabTo(page, open, 60);
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/\?qid=[0-9a-f]{24}&config=hybrid$/);
  await expect(page.getByTestId('meta')).toContainText('config hybrid - gold found:');
});

test.describe('390 px wide (phone)', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('compare and failure explorer fit; wide tables scroll in their region', async ({ page }) => {
    await page.goto(`/eval/compare?ids=${dense.id},${fts.id}`);
    await expect(page.getByTestId('compare-overall')).toBeVisible();
    await expectNoPageOverflow(page);

    await page.goto(`/eval/runs/${dense.id}`);
    await expect(page.getByTestId('question-card').first()).toBeVisible();
    // The summary table is wider than the phone; its region scrolls and is focusable.
    await expect(page.getByRole('region', { name: /Gold paragraphs found in the top 10/ })).toHaveAttribute(
      'tabindex',
      '0',
    );
    await expectNoPageOverflow(page);
  });

  test('the Eval lab table scrolls inside its region, not the page', async ({ page }) => {
    // Known defect (reported): the visually hidden "Details" header (.sr-only, position:
    // absolute) of the runs table's last column escapes the overflow-x region, because
    // .table-wrap is not a positioned element. The page scrolls sideways to 768 px at 390.
    test.fail(true, '.sr-only escapes .table-wrap: apps/web/app/globals.css .table-wrap needs position: relative');
    await page.goto(`/eval?subset=${SUBSET}`);
    await expect(page.getByTestId('run-row')).toHaveCount(runs.length);
    await expect(page.getByRole('region', { name: /Latest complete run per config/ })).toHaveAttribute('tabindex', '0');
    await expectNoPageOverflow(page);
  });
});

test('axe: Eval lab, compare and failure explorer on real runs', async ({ page }, testInfo) => {
  await page.goto(`/eval?subset=${SUBSET}`);
  await expect(page.getByTestId('run-row')).toHaveCount(runs.length);
  await expectNoAxeViolations(page, testInfo, 'eval');

  await page.goto(`/eval/compare?ids=${dense.id},${fts.id}`);
  await expect(page.getByTestId('compare-comparison')).toBeVisible();
  await expectNoAxeViolations(page, testInfo, 'compare');

  await page.goto(`/eval/runs/${fts.id}`);
  await expect(page.getByTestId('question-card').first()).toBeVisible();
  await expectNoAxeViolations(page, testInfo, 'failures');
});
