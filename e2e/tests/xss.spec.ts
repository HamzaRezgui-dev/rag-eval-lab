import { expect, test } from '@playwright/test';

// XSS-1: hostile passage text and titles render as literal text. The api response is
// replaced in the browser so the fixture does not have to live in the database.
const PAYLOAD_IMG = '<img src=x onerror="window.__xss=1">';
const PAYLOAD_MD = '[click](javascript:window.__xss=2)';
const PAYLOAD_SCRIPT = '<script>window.__xss=3</script>';

test('hostile passage content renders as text, never as HTML', async ({ page }) => {
  let dialogs = 0;
  page.on('dialog', async (d) => {
    dialogs += 1;
    await d.dismiss();
  });
  await page.route('**/api/search', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        config: 'fts',
        k: 1,
        results: [
          {
            chunkId: 1,
            rank: 1,
            score: 1,
            title: `${PAYLOAD_IMG} javascript:alert(1)`,
            text: '',
            sentences: [`${PAYLOAD_IMG} `, `${PAYLOAD_MD} `, PAYLOAD_SCRIPT],
            gold: { isGold: true, sentIds: [0] },
          },
        ],
        timingsMs: { fts: 1, total: 1 },
        license: { spdx: 'CC-BY-SA-4.0', attribution: 'test' },
      }),
    });
  });

  await page.goto('/search');
  await page.getByTestId('question-input').fill('hostile fixture');
  await page.getByTestId('search').click();

  const result = page.getByTestId('result');
  await expect(result).toHaveCount(1);
  const text = page.getByTestId('result-text');
  await expect(text).toContainText(PAYLOAD_IMG);
  await expect(text).toContainText(PAYLOAD_MD);
  await expect(text).toContainText(PAYLOAD_SCRIPT);
  await expect(page.getByTestId('result-title')).toContainText(PAYLOAD_IMG);
  // No element was created from the payload, nothing executed.
  await expect(result.locator('img, script, a[href^="javascript"]')).toHaveCount(0);
  expect(
    await page.evaluate(() => (window as unknown as { __xss?: number }).__xss),
  ).toBeUndefined();
  expect(dialogs).toBe(0);
  // The title link is built from a fixed prefix plus the encoded title.
  const href = await page.getByTestId('result-title').getAttribute('href');
  expect(href?.startsWith('https://en.wikipedia.org/wiki/')).toBe(true);
});
