import { expect, test, type Page } from '@playwright/test';
import {
  FREE_TEXT,
  answerRegion,
  askButton,
  askFreeText,
  cancelButton,
  expectAnswered,
  problemAlert,
  questionBox,
  statusRegion,
  waitAskIdle,
  withMarker,
} from './support/ask';

// Error recovery on the Ask page. Stream errors come from the fake llm (markers); the
// refusals before the stream that the fake cannot produce (Ask disabled) are mocked at
// the browser. Every error shows the UI's fixed text for its code (XSS-4): never the
// api's `message`, never text the model streamed before the error.
//
// `fake-llm:error` feeds the api's circuit breaker (3 llm failures in a row open it for
// 30 s): this file uses it once. Tests that leave an ask running wait in afterEach until
// the api admits a new ask from this client, so the next test starts clean.

test.afterEach(async ({ request }) => {
  await waitAskIdle(request);
});

/** The error notice for `code` is shown, focused, with the fixed title. */
async function expectProblem(page: Page, code: string, title: string) {
  const alert = problemAlert(page);
  await expect(alert).toHaveAttribute('data-code', code);
  await expect(alert).toHaveRole('alert');
  await expect(alert).toContainText(title);
  await expect(alert).toBeFocused();
  await expect(answerRegion(page).getByTestId('answer-text')).toHaveCount(0);
}

test('invalid model output: fixed error text, nothing of the output shown, Retry asks again', async ({
  page,
}) => {
  await askFreeText(page, withMarker('invalid'));
  await expectProblem(page, 'invalid_output', 'The model gave an invalid answer');
  // The fake's raw output is "The answer is probably Paris."
  await expect(page.getByText('probably Paris')).toHaveCount(0);
  await expect(page.getByTestId('citations')).toHaveCount(0);
  await expect(askButton(page)).toBeEnabled();

  // Retry re-sends the same ask (same marker, same outcome): the notice comes back.
  const retried = page.waitForRequest((r) => r.url().endsWith('/api/ask') && r.method() === 'POST');
  await problemAlert(page).getByRole('button', { name: 'Retry' }).click();
  expect((await retried).postDataJSON()).toMatchObject({
    question: withMarker('invalid'),
    config: 'dense',
    k: 3,
  });
  await expectProblem(page, 'invalid_output', 'The model gave an invalid answer');
});

test('truncated output (length limit): "cut off", the partial text is not shown', async ({
  page,
}) => {
  await askFreeText(page, withMarker('truncated'));
  await expectProblem(page, 'truncated', 'The answer was cut off');
  await expect(page.getByText('a very long')).toHaveCount(0);
  await expect(problemAlert(page).getByRole('button', { name: 'Retry' })).toBeVisible();
});

test('upstream generator error mid-stream: "unavailable" with Retry, streamed text dropped', async ({
  page,
}) => {
  await askFreeText(page, withMarker('error'));
  await expectProblem(page, 'generator_unavailable', 'The answer generator is unavailable');
  await expect(problemAlert(page)).toContainText('The local model is not responding right now.');
  await expect(problemAlert(page).getByRole('button', { name: 'Retry' })).toBeVisible();
  // The passages retrieved before the failure stay visible; no answer, no citations.
  await expect(page.getByTestId('ask-passages')).toBeVisible();
  await expect(page.getByTestId('citations')).toHaveCount(0);
});

test('slow prompt phase: Cancel (keyboard) stops the ask, focus returns to the question, the next ask works', async ({
  page,
  request,
}) => {
  await askFreeText(page, withMarker('slow'));
  // The Ask button is disabled while the ask runs, so focus moves to Cancel.
  await expect(cancelButton(page)).toBeFocused();
  // While busy the submit button is renamed "Asking..." and disabled.
  await expect(page.getByRole('button', { name: 'Asking...' })).toBeDisabled();
  await expect(askButton(page)).toHaveCount(0);
  await expect(questionBox(page)).not.toBeEditable();
  // In the 8 s prompt phase: passages are in, the model is reading them.
  await expect(page.getByTestId('answer-wait')).toContainText('Reading the passages');
  await expect(answerRegion(page)).toHaveAttribute('aria-busy', 'true');
  await expect(statusRegion(page)).toContainText('Generating the answer...');

  await page.keyboard.press('Enter');
  await expect(statusRegion(page)).toHaveText('Stopped. Nothing more is generated for this ask.');
  await expect(questionBox(page)).toBeFocused();
  await expect(questionBox(page)).toBeEditable();
  await expect(cancelButton(page)).toHaveCount(0);
  await expect(page.getByTestId('answer-text')).toHaveCount(0);
  await expect(problemAlert(page)).toHaveCount(0);

  // The api frees this client's ask once the llm has let go (DOS-3); then a new ask
  // from the same page is answered normally.
  await waitAskIdle(request);
  await questionBox(page).fill(FREE_TEXT);
  await askButton(page).click();
  await expectAnswered(page);
  await expect(answerRegion(page).getByTestId('answer-text')).not.toBeEmpty();
});

test('a second ask while one runs (another tab): 429 ask_in_progress, Retry works once the first ends', async ({
  page,
  context,
  request,
}) => {
  await askFreeText(page, withMarker('slow'));
  await expect(page.getByTestId('answer-wait')).toBeVisible();

  const other = await context.newPage();
  await askFreeText(other, FREE_TEXT);
  await expectProblem(other, 'ask_in_progress', 'Another ask is still running');
  await expect(problemAlert(other)).toContainText('Only one ask at a time per visitor');
  // The api's own message is never shown (XSS-4).
  await expect(other.getByText('already in progress')).toHaveCount(0);
  // Refused before the stream: no passages, nothing in the answer area.
  await expect(other.getByTestId('ask-passages')).toHaveCount(0);

  // The first tab is unaffected and can be cancelled; then Retry in the second succeeds.
  await expect(page.getByTestId('answer-wait')).toBeVisible();
  await cancelButton(page).click();
  await expect(statusRegion(page)).toHaveText('Stopped. Nothing more is generated for this ask.');
  await waitAskIdle(request);
  await problemAlert(other).getByRole('button', { name: 'Retry' }).click();
  await expectAnswered(other);
  await expect(problemAlert(other)).toHaveCount(0);
  await other.close();
});

test.describe('refusals before the stream (mocked: the CI stack cannot turn Ask off)', () => {
  test('Ask not enabled (503 without Retry-After): explained, no Retry', async ({ page }) => {
    await page.route('**/api/ask', (route) =>
      route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({
          code: 'generator_unavailable',
          message: 'SERVER MESSAGE NOT FOR THE UI',
        }),
      }),
    );
    await askFreeText(page, FREE_TEXT);
    await expectProblem(page, 'generator_unavailable', 'Ask is not enabled here');
    await expect(problemAlert(page)).toContainText('Search and the Eval lab still work.');
    await expect(problemAlert(page).getByRole('button', { name: 'Retry' })).toHaveCount(0);
    await expect(page.getByText('SERVER MESSAGE NOT FOR THE UI')).toHaveCount(0);
    await expect(askButton(page)).toBeEnabled();
  });

  test('breaker open (503 with Retry-After): "unavailable", the wait in seconds, Retry', async ({
    page,
  }) => {
    await page.route('**/api/ask', (route) =>
      route.fulfill({
        status: 503,
        headers: { 'retry-after': '27' },
        contentType: 'application/json',
        body: JSON.stringify({ code: 'generator_unavailable', message: 'x' }),
      }),
    );
    await askFreeText(page, FREE_TEXT);
    await expectProblem(page, 'generator_unavailable', 'The answer generator is unavailable');
    await expect(problemAlert(page)).toContainText('Retry in 27 s.');
    await expect(problemAlert(page).getByRole('button', { name: 'Retry' })).toBeVisible();
  });
});
