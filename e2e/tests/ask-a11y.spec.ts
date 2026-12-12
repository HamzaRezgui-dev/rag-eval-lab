import { expect, test } from '@playwright/test';
import { QID, expectNoAxeViolations, expectNoPageOverflow, tabTo } from './support/helpers';
import {
  FREE_TEXT,
  OFF_TOPIC,
  answerRegion,
  askButton,
  askFreeText,
  citationLinks,
  expectAnswered,
  passages,
  problemAlert,
  questionBox,
  statusRegion,
  withMarker,
} from './support/ask';

// Accessibility of the Ask page on the fake llm: a keyboard-only journey, axe-core
// (WCAG 2.x A/AA, any violation fails, as in a11y.spec.ts) in the idle, answered, gated,
// "not supported" and error states, and a 390 px phone width.

test('keyboard only: type, ask, focus lands on the answer, a citation moves focus to its passage', async ({
  page,
}) => {
  await page.goto('/ask');
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Skip to content' })).toBeFocused();

  await tabTo(page, questionBox(page));
  await page.keyboard.type(FREE_TEXT);
  // The selects work from the keyboard too: k 3 -> 2 with the arrow keys.
  const k = page.getByRole('combobox', { name: 'Passages' });
  await tabTo(page, k);
  await page.keyboard.press('ArrowUp');
  await expect(k).toHaveValue('2');
  await tabTo(page, askButton(page));
  await page.keyboard.press('Enter');

  // When the ask ends, focus moves to the Answer heading (the button that had it is gone).
  await expectAnswered(page);
  await expect(page.getByRole('heading', { name: 'Answer', exact: true })).toBeFocused();
  await expect(passages(page)).toHaveCount(2);

  const first = citationLinks(page).first();
  await tabTo(page, first, 5);
  const target = page.locator((await first.getAttribute('href'))!);
  await page.keyboard.press('Enter');
  await expect(target).toBeFocused();
  await expect(target).toHaveClass(/\bhighlighted\b/);
  await expect(target).toBeInViewport();
  // The focused passage shows a focus indicator.
  expect(await target.evaluate((el) => getComputedStyle(el).outlineStyle)).not.toBe('none');
});

test('axe: Ask idle, then with a picked dataset question', async ({ page }, testInfo) => {
  await page.goto('/ask');
  await expect(questionBox(page)).toBeEditable();
  await expect(askButton(page)).toBeDisabled();
  await expectNoAxeViolations(page, testInfo, 'ask-idle');

  await page.goto(`/ask?qid=${QID}`);
  await expect(page.getByRole('region', { name: 'Picked question' })).toContainText(QID);
  await expect(askButton(page)).toBeEnabled();
  await expectNoAxeViolations(page, testInfo, 'ask-picked');
});

test('axe: answered (streaming done) with citations, timings, gold and a highlighted passage', async ({
  page,
}, testInfo) => {
  await page.goto(`/ask?qid=${QID}`);
  await expect(askButton(page)).toBeEnabled();
  await askButton(page).click();
  await expectAnswered(page);
  await expect(page.getByTestId('ask-gold')).toBeVisible();
  await citationLinks(page).first().click();
  await expect(page.locator('.passage.highlighted')).toHaveCount(1);
  await expectNoAxeViolations(page, testInfo, 'ask-answered');
});

test('axe: "No confident answer" and "Not supported" (disclosure open)', async ({
  page,
}, testInfo) => {
  await askFreeText(page, OFF_TOPIC);
  await expect(statusRegion(page)).toHaveText('No confident answer for this question.');
  await expectNoAxeViolations(page, testInfo, 'ask-low-relevance');

  await askFreeText(page, withMarker('unsupported'));
  await expect(answerRegion(page).getByTestId('answer-unsupported')).toBeVisible();
  await page.getByText('Show the uncited model text').click();
  await expect(page.getByTestId('unsupported-text')).toBeVisible();
  await expectNoAxeViolations(page, testInfo, 'ask-unsupported');
});

test('axe: error state (invalid model output, focused alert with Retry)', async ({
  page,
}, testInfo) => {
  await askFreeText(page, withMarker('invalid'));
  await expect(problemAlert(page)).toBeFocused();
  await expect(problemAlert(page).getByRole('button', { name: 'Retry' })).toBeVisible();
  await expectNoAxeViolations(page, testInfo, 'ask-error');
});

test.describe('390 px wide (phone)', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('an answered ask fits the width; controls, citations and passages stay usable', async ({
    page,
  }) => {
    await page.goto(`/ask?qid=${QID}`);
    await expect(askButton(page)).toBeInViewport();
    await expect(page.getByRole('button', { name: 'Random HotpotQA question' })).toBeVisible();
    await expect(
      page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Ask' }),
    ).toBeVisible();
    await expectNoPageOverflow(page);

    await askButton(page).click();
    await expectAnswered(page);
    await expectNoPageOverflow(page);
    for (const box of [
      await answerRegion(page).boundingBox(),
      await page.getByRole('region', { name: 'Timings' }).boundingBox(),
      await passages(page).first().boundingBox(),
    ]) {
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(390);
    }
    // A citation far above its passage scrolls it into view on a small screen.
    const last = citationLinks(page).last();
    const target = page.locator((await last.getAttribute('href'))!);
    await last.click();
    await expect(target).toBeFocused();
    await expect(target).toBeInViewport();
  });
});
