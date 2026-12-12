import AxeBuilder from '@axe-core/playwright';
import {
  expect,
  type APIRequestContext,
  type Locator,
  type Page,
  type TestInfo,
} from '@playwright/test';

/** Known ci-fixture question (comparison): gold "Jean-Pierre Jeunet" and "Delmer Daves".
 * Measured on the ci fixture at k 10: dense finds both (ranks 1, 2), hybrid both (1, 4),
 * fts only Jeunet (rank 2). The gate baseline (eval/baselines/ci.json) pins these configs. */
export const QID = '5adde3a45542997545bbbdc2';

/** Press Tab until `target` has focus, as a keyboard-only user would. Fails if it takes
 * more than `max` presses (the element is not reachable, or the order is broken). */
export async function tabTo(page: Page, target: Locator, max = 40): Promise<void> {
  for (let i = 0; i < max; i++) {
    await page.keyboard.press('Tab');
    if (await target.evaluate((el) => el === document.activeElement)) {
      // The focus indicator must be visible (globals.css :focus-visible outline).
      const outline = await target.evaluate((el) => getComputedStyle(el).outlineStyle);
      expect(outline, 'visible focus indicator').not.toBe('none');
      return;
    }
  }
  throw new Error(`not reachable with ${max} Tab presses: ${target}`);
}

/** The page itself must not scroll sideways (wide tables scroll inside their region). */
export async function expectNoPageOverflow(page: Page): Promise<void> {
  const { scroll, client } = await page.evaluate(() => ({
    scroll: document.documentElement.scrollWidth,
    client: document.documentElement.clientWidth,
  }));
  expect(scroll, 'page width at this viewport').toBeLessThanOrEqual(client);
}

/** axe-core with the WCAG 2.x A/AA rule sets. Violations are attached to the report in
 * readable form, then the test fails on any of them. */
export async function expectNoAxeViolations(page: Page, testInfo: TestInfo, name: string) {
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  const lines = results.violations.map(
    (v) =>
      `${v.id} (${v.impact}): ${v.help}\n` +
      v.nodes
        .map((n) => `  ${n.target.join(' ')}: ${n.failureSummary?.replace(/\n/g, ' ')}`)
        .join('\n'),
  );
  if (lines.length)
    await testInfo.attach(`axe-${name}`, { body: lines.join('\n\n'), contentType: 'text/plain' });
  expect(lines, `axe violations on ${name}`).toEqual([]);
}

export interface Run {
  id: string;
  configName: string;
  searchMode: string;
  metrics: Record<string, Record<string, number>>;
}

export interface ResultItem {
  questionId: string;
  question: string;
  type: string;
  gold: { chunkId: number; title: string | null; rank: number | null }[];
  nFound: number;
}

/** Stored runs, read through web's proxy like the UI does. Seeding is the caller's job
 * (`ml-cli eval retrieval`); a missing run is an error with the command to fix it. */
export async function latestRuns(request: APIRequestContext, subset: string): Promise<Run[]> {
  const res = await request.get(`/api/runs/latest?subset=${subset}`);
  expect(res.status()).toBe(200);
  return ((await res.json()) as { items: Run[] }).items;
}

export function requireRun(runs: Run[], configName: string, searchMode: string): Run {
  const run = runs.find((r) => r.configName === configName && r.searchMode === searchMode);
  if (!run)
    throw new Error(
      `no stored ${configName} (${searchMode}) run: seed it with ` +
        '`docker compose --profile tools run --rm --no-deps ml-cli eval retrieval --config <name> --subset ci`',
    );
  return run;
}

export async function missedItems(
  request: APIRequestContext,
  runId: string,
  missed: 'one' | 'both',
  k: number,
): Promise<{ total: number; items: ResultItem[] }> {
  const res = await request.get(
    `/api/runs/${runId}/results?missed=${missed}&k=${k}&page=1&pageSize=10`,
  );
  expect(res.status()).toBe(200);
  return (await res.json()) as { total: number; items: ResultItem[] };
}

/** Same formatting as the UI (lib/metrics.ts fmtMetric / fmtDelta). */
export const fmt = (v: number) => v.toFixed(3);
export function fmtDelta(v: number): string {
  const s = Math.abs(v).toFixed(3);
  if (Number(s) === 0) return (0).toFixed(3);
  return `${v > 0 ? '+' : '−'}${s}`;
}

/** Asserts the search page shows the gold status the failure explorer stored for `item`
 * at cutoff k: same found count, the same gold titles found and missing. */
export async function expectSearchMatchesStored(page: Page, item: ResultItem, k: number) {
  const found = item.gold.filter((g) => g.rank !== null && g.rank <= k);
  const missing = item.gold.filter((g) => g.rank === null || g.rank > k);
  await expect(page.getByTestId('meta')).toContainText(
    `gold found: ${found.length}/${item.gold.length}`,
  );
  const goldResults = page.locator('[data-testid="result"][data-gold="true"]');
  await expect(goldResults.getByTestId('result-title')).toHaveText(
    found.sort((a, b) => a.rank! - b.rank!).map((g) => g.title ?? ''),
  );
  if (missing.length) {
    for (const g of missing)
      await expect(page.getByTestId('missing-gold')).toContainText(g.title ?? '');
  } else {
    await expect(page.getByTestId('missing-gold')).toHaveCount(0);
  }
}
