import { expect, test } from '@playwright/test';
import { QID, expectNoAxeViolations, expectNoPageOverflow } from './support/helpers';
import { mockRuns } from './support/mock-runs';

// The home page, the move of search from / to /search, and the site's look in dark mode and
// at phone width. The example results are recorded (apps/web/lib/home-examples.json), so
// nothing here spends a search except the redirect test (one).

test('home: switch the example, then open it on the search page', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Two passages, one answer');
  await expect(page.getByTestId('example-answer')).toContainText('Deftones');
  await page.getByRole('button', { name: 'Coffee in space' }).click();
  await expect(page.getByTestId('example-question')).toContainText('espresso');
  await expect(page.getByTestId('example-answer')).toContainText('Samantha Cristoforetti');
  await expect(page.getByRole('link', { name: 'Run this question now' })).toHaveAttribute(
    'href',
    /^\/search\?qid=[0-9a-f]{24}$/,
  );
});

test('a link from when search lived at / still opens that search', async ({ page }) => {
  await page.goto(`/?qid=${QID}&config=fts&k=5`);
  await expect(page).toHaveURL(new RegExp(`/search\\?qid=${QID}&config=fts&k=5$`));
  await expect(page.getByTestId('picked')).toContainText('Delmer Daves');
});

test('the tab icon: every linked file and /favicon.ico answer with an image', async ({ page }) => {
  await page.goto('/');
  const links = await page
    .locator('link[rel="icon"], link[rel="apple-touch-icon"]')
    .evaluateAll((all) => all.map((l) => (l as HTMLLinkElement).href));
  expect(links.length).toBeGreaterThanOrEqual(3);
  for (const url of [...links, '/favicon.ico']) {
    const res = await page.request.get(url);
    expect(res.status(), url).toBe(200);
    expect(res.headers()['content-type'], url).toMatch(/^image\//);
  }
});

test('the web fonts load from this origin under the CSP', async ({ page }) => {
  await page.goto('/');
  const loaded = await page.evaluate(async () => {
    await document.fonts.ready;
    return [...document.fonts].filter((f) => f.status === 'loaded').map((f) => f.family);
  });
  expect(loaded.some((f) => f.includes('Gabarito'))).toBe(true);
  expect(loaded.some((f) => f.includes('Figtree'))).toBe(true);
});

for (const colorScheme of ['light', 'dark'] as const) {
  test.describe(`${colorScheme} mode`, () => {
    // Reduced motion: axe must not read colors halfway through the highlight animation.
    test.use({ colorScheme, contextOptions: { reducedMotion: 'reduce' } });

    test('axe: home, search, ask and Eval lab', async ({ page }, testInfo) => {
      await mockRuns(page);
      await page.goto('/');
      await expect(page.getByTestId('example-answer')).toBeVisible();
      await expect(page.getByTestId('finding')).toBeVisible();
      await expectNoAxeViolations(page, testInfo, `home-${colorScheme}`);
      await page.goto('/search');
      await expect(page.getByRole('button', { name: 'Random HotpotQA question' })).toBeEnabled();
      await expectNoAxeViolations(page, testInfo, `search-${colorScheme}`);
      await page.goto('/ask');
      await expect(page.getByTestId('ask-random')).toBeEnabled();
      await expectNoAxeViolations(page, testInfo, `ask-${colorScheme}`);
      await page.goto('/eval');
      await expect(page.locator('.plot svg')).toHaveCount(2);
      await expectNoAxeViolations(page, testInfo, `eval-${colorScheme}`);
    });
  });
}

for (const width of [360, 1280]) {
  test(`charts and home fit a ${width} px window`, async ({ page }) => {
    await mockRuns(page);
    await page.setViewportSize({ width, height: 844 });
    await page.goto('/');
    await expect(page.getByTestId('example-answer')).toBeVisible();
    await expect(page.getByTestId('finding')).toBeVisible();
    await expectNoPageOverflow(page);
    await page.goto('/eval');
    await expect(page.locator('.plot svg')).toHaveCount(2);
    await expectNoPageOverflow(page);
    // Each plot is drawn at the width of its box: not cut off, not left half empty.
    for (const plot of await page.locator('.plot').all()) {
      await expect
        .poll(async () => {
          const box = (await plot.boundingBox())!;
          const svg = (await plot.locator('svg').boundingBox())!;
          const drawn = Number(await plot.locator('svg').getAttribute('width'));
          return Math.max(Math.abs(box.width - svg.width), Math.abs(box.width - drawn));
        })
        .toBeLessThanOrEqual(1);
    }
  });
}
