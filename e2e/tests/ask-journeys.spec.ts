import { expect, test } from '@playwright/test';
import { QID } from './support/helpers';
import {
  FREE_TEXT,
  OFF_TOPIC,
  answerRegion,
  askButton,
  askFreeText,
  citationLinks,
  expectAnswered,
  passages,
  questionBox,
  recordStreaming,
  statusRegion,
  withMarker,
} from './support/ask';

// Main Ask journeys on the fake llm (`ask` project): a dataset question with streamed
// answer, citations and timings; free text; the relevance gate; answers the UI must not
// present as answers (no citations, abstain). Each test is one ask from a fresh page.

test('dataset question: streamed answer, citations focus their passage, timings, gold', async ({
  page,
}) => {
  await page.goto(`/ask?qid=${QID}`);
  await expect(page.getByRole('region', { name: 'Picked question' })).toContainText(QID);
  await expect(page).toHaveURL(new RegExp(`\\?qid=${QID}$`));
  const partials = await recordStreaming(page);
  await askButton(page).click();

  await expectAnswered(page);
  const answer = answerRegion(page).getByTestId('answer-text');
  const final = (await answer.textContent()) ?? '';

  // Streamed: the answer grew in several steps, each a prefix of the final answer.
  const seen = await partials();
  expect(
    seen.length,
    `partial answers seen while streaming: ${JSON.stringify(seen)}`,
  ).toBeGreaterThan(1);
  for (const p of seen) expect(final.startsWith(p), `"${p}" is a prefix of "${final}"`).toBe(true);
  await expect(answerRegion(page)).toHaveAttribute('aria-busy', 'false');

  // The fake answers with the title of passage [1] and cites [1] and [2].
  const list = passages(page);
  await expect(list).toHaveCount(3);
  await expect(list.nth(0).getByTestId('in-prompt')).toHaveText('[1] in prompt');
  const firstTitle = (await list.nth(0).getByTestId('result-title').textContent()) ?? '';
  expect(final).toBe(firstTitle);
  await expect(statusRegion(page)).toContainText(`Answer: ${final}. Cites 2 passages.`);

  const cites = citationLinks(page);
  await expect(cites).toHaveCount(2);
  await expect(cites.nth(0)).toHaveText(`[1] ${firstTitle}`);
  await expect(page.getByTestId('citation-invalid')).toHaveCount(0);
  await expect(list.getByTestId('cited-badge')).toHaveCount(2);

  // Clicking a citation focuses and highlights the passage it names, and only that one.
  const second = cites.nth(1);
  const target = page.locator((await second.getAttribute('href'))!);
  await second.click();
  await expect(target).toBeFocused();
  await expect(target).toHaveClass(/\bhighlighted\b/);
  await expect(target).toBeInViewport();
  await expect(page.locator('.passage.highlighted')).toHaveCount(1);
  await expect(target.getByTestId('in-prompt')).toHaveText('[2] in prompt');
  // In-page anchor only: the address bar keeps the shareable qid link.
  await expect(page).toHaveURL(new RegExp(`\\?qid=${QID}$`));

  // Timings come from the done event: llama.cpp's own counts (the fake's fixed values).
  const timings = page.getByRole('region', { name: 'Timings' });
  await expect(timings.locator('[data-stage="retrieval"]')).toContainText('Retrieval');
  await expect(timings.locator('[data-stage="ttft"]')).toContainText('Time to first token');
  await expect(timings.locator('[data-stage="prompt"]')).toContainText('321 tokens');
  await expect(timings.locator('[data-stage="gen"]')).toContainText('19 tokens');

  // A dataset question shows its HotpotQA gold answer after the model answered.
  await expect(page.getByTestId('ask-gold')).toContainText('HotpotQA gold answer:');
  await expect(page.getByTestId('ask-gold').locator('strong')).not.toBeEmpty();
});

test('free text: answered with citations, no gold answer, question never in the URL', async ({
  page,
}) => {
  await askFreeText(page, FREE_TEXT);
  await expectAnswered(page);
  await expect(answerRegion(page).getByTestId('answer-text')).not.toBeEmpty();
  await expect(citationLinks(page)).toHaveCount(2);
  await expect(page.getByTestId('ask-gold')).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Picked question' })).toHaveCount(0);
  expect(new URL(page.url()).search).toBe('');
  // The question stays editable for the next ask.
  await expect(questionBox(page)).toHaveValue(FREE_TEXT);
  await expect(questionBox(page)).toBeEditable();
});

test('relevance gate: an off-topic (injection) ask gets "No confident answer" and the model is not run', async ({
  page,
}) => {
  await askFreeText(page, OFF_TOPIC);
  await expect(statusRegion(page)).toHaveText('No confident answer for this question.');
  const answer = answerRegion(page);
  await expect(answer.getByTestId('answer-low-relevance')).toContainText('No confident answer');
  await expect(answer.getByTestId('answer-low-relevance')).toContainText('the model was not asked');
  await expect(answer.getByTestId('answer-text')).toHaveCount(0);
  await expect(page.getByTestId('citations')).toHaveCount(0);

  // What retrieval found is still shown, but nothing went into a prompt.
  await expect(page.getByTestId('ask-passages')).toContainText(
    'What retrieval found. The model was not run.',
  );
  await expect(passages(page)).toHaveCount(3);
  await expect(page.getByTestId('in-prompt')).toHaveCount(0);
  // Only the retrieval timing exists; no model stage is shown as 0.
  const timings = page.getByRole('region', { name: 'Timings' });
  await expect(timings.locator('[data-stage]')).toHaveCount(1);
  await expect(timings.locator('[data-stage="retrieval"]')).toBeVisible();
  await expect(timings).toContainText('The model did not run for this question.');
  await expect(askButton(page)).toBeEnabled();
});

test('an answer without citations is "Not supported", its text only behind a disclosure', async ({
  page,
}) => {
  await askFreeText(page, withMarker('unsupported'));
  await expect(statusRegion(page)).toContainText('Answer ready.');
  await expect(statusRegion(page)).toContainText('Not supported by the shown passages.');

  const box = answerRegion(page).getByTestId('answer-unsupported');
  await expect(box).toContainText('Not supported by the shown passages');
  await expect(box).toContainText('The model cited no passage for its text');
  await expect(answerRegion(page).getByTestId('answer-text')).toHaveCount(0);
  await expect(page.getByTestId('citations')).toHaveCount(0);
  await expect(page.getByTestId('cited-badge')).toHaveCount(0);

  // The uncited text (the fake's: title of passage [1]) is collapsed until asked for.
  const text = page.getByTestId('unsupported-text');
  await expect(text).toBeHidden();
  await page.getByText('Show the uncited model text').click();
  const firstTitle = (await passages(page).nth(0).getByTestId('result-title').textContent()) ?? '';
  await expect(text).toBeVisible();
  await expect(text).toHaveText(firstTitle);
});

test('the model abstains ("not in the passages"): shown as no answer, no text to reveal', async ({
  page,
}) => {
  await askFreeText(page, withMarker('abstain'));
  await expect(statusRegion(page)).toContainText('Not supported by the shown passages.');
  const box = answerRegion(page).getByTestId('answer-unsupported');
  await expect(box).toContainText('The model found no answer in the passages.');
  await expect(page.getByText('Show the uncited model text')).toHaveCount(0);
  await expect(answerRegion(page).getByTestId('answer-text')).toHaveCount(0);
  await expect(page.getByTestId('citations')).toHaveCount(0);
  // The passages it read are still listed as in the prompt.
  await expect(page.getByTestId('in-prompt')).toHaveCount(3);
});
