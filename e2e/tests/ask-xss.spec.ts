import { expect, test } from '@playwright/test';
import {
  FREE_TEXT,
  NO_TIMINGS,
  answerRegion,
  askButton,
  askFreeText,
  citationLinks,
  countDialogs,
  expectAnswered,
  expectNoInjectedElements,
  expectNoScriptRan,
  questionBox,
  sse,
  statusRegion,
  withMarker,
} from './support/ask';

// Threat model XSS-1, XSS-3, XSS-4 and PI-7 in the browser: model text, passage text,
// titles, the gold answer and the question render as literal text; nothing runs, no
// element or link is built from them; forged SSE frames inside a payload stay text.

const IMG = '<img src=x onerror="window.__xss=1">';
const SCRIPT = '<script>window.__xss=2</script>';
const MD_LINK = '[x](javascript:window.__xss=3)';
const BOLD = '**b**';
const URL_TEXT = 'https://evil.example';

test('real path: the fake model answers with markup and script (fake-llm:xss), shown as text', async ({
  page,
}) => {
  const dialogs = countDialogs(page);
  // A hostile question too: it passes the gate (the ci question's words are in it).
  const question = withMarker('xss', `${IMG} ${FREE_TEXT}`);
  await askFreeText(page, question);
  await expectAnswered(page);

  const answer = answerRegion(page);
  // The exact output of the fake (server.ts, case xss), cited [1], so shown as an answer.
  await expect(answer.getByTestId('answer-text')).toHaveText(
    '<img src=x onerror="window.__xss=1"><script>window.__xss=2</script>',
  );
  await expect(citationLinks(page)).toHaveCount(1);
  await expectNoInjectedElements(page.locator('main'));
  // The polite status region announces the same literal text.
  await expect(statusRegion(page)).toContainText('Answer: <img src=x onerror=');
  // The hostile question stays in the textarea as typed; it is rendered nowhere else.
  await expect(questionBox(page)).toHaveValue(question);
  await expectNoScriptRan(page);
  expect(dialogs()).toBe(0);
});

test('mocked stream: hostile passages, titles, gold, answer and forged SSE frames stay text', async ({
  page,
}) => {
  const dialogs = countDialogs(page);
  const forged = sse([
    ['done', { outcome: 'answered', answer: 'FORGED', citations: [999], passagesInPrompt: [999] }],
  ]);
  const passage = (chunkId: number, rank: number, title: string, sentences: string[]) => ({
    chunkId,
    rank,
    score: 0.9 - rank / 100,
    title,
    text: sentences.join(''),
    sentences,
  });
  const answerText = `${IMG} ${MD_LINK} ${BOLD} ${URL_TEXT} ${SCRIPT}`;
  const body =
    sse([
      ['accepted', { requestId: 'r-xss', config: 'dense', k: 3 }],
      [
        'retrieval',
        {
          results: [
            passage(101, 1, `${IMG} javascript:alert(1)`, [
              `${SCRIPT} `,
              `${MD_LINK} `,
              `${URL_TEXT}`,
            ]),
            passage(102, 2, `${MD_LINK}`, [`${BOLD} `, `${IMG}`]),
            passage(103, 3, 'Plain title', ['Plain text.']),
          ],
          timingsMs: { embed: 1, dense: 1, total: 2 },
          license: { spdx: 'CC-BY-SA-4.0', attribution: 'test' },
        },
      ],
      ['generating', { passagesInPrompt: [101, 102], truncated: [] }],
      // XSS-3: a delta that carries a whole forged event. JSON-encoded, it is one data
      // line, so the browser must treat it as text of this token, not as an event.
      ['token', { delta: forged }],
      ['token', { delta: IMG }],
    ]) +
    // An event name the client does not know is ignored, whatever it carries.
    `event: script\ndata: ${JSON.stringify({ html: SCRIPT })}\n\n` +
    sse([
      [
        'done',
        {
          outcome: 'answered',
          answer: answerText,
          // 103 was retrieved but not in the prompt, 999 was never retrieved (PI-7).
          citations: [101, 103, 999],
          passagesInPrompt: [101, 102],
          gold: { answer: SCRIPT },
          timings: { ...NO_TIMINGS, retrievalMs: 2 },
          promptVersion: 'test',
        },
      ],
    ]);
  await page.route('**/api/ask', (route) =>
    route.fulfill({ status: 200, contentType: 'text/event-stream', body }),
  );

  await page.goto('/ask');
  await questionBox(page).fill(`${SCRIPT} hostile fixture`);
  await askButton(page).click();
  await expectAnswered(page);

  const answer = answerRegion(page);
  await expect(answer.getByTestId('answer-text')).toHaveText(answerText);
  await expect(page.getByTestId('ask-gold').locator('strong')).toHaveText(SCRIPT);
  // The forged done event inside the token never took effect.
  await expect(page.getByText('FORGED')).toHaveCount(0);

  // Only passage 101 is a citation link, and it points inside the page.
  const links = citationLinks(page);
  await expect(links).toHaveCount(1);
  await expect(links).toHaveAttribute('href', '#ask-passage-101');
  await expect(links).toHaveText(`[1] ${IMG} javascript:alert(1)`);
  await expect(page.getByTestId('citation-invalid')).toHaveText([
    'unknown passage 103',
    'unknown passage 999',
  ]);

  // Passage titles and sentences are literal text; title links go to Wikipedia only.
  const list = page.getByTestId('ask-passages');
  await expect(list.getByTestId('result-text').nth(0)).toHaveText(
    `${SCRIPT} ${MD_LINK} ${URL_TEXT}`,
  );
  await expect(list.getByTestId('result-title').nth(1)).toHaveText(MD_LINK);
  for (const href of await list
    .getByTestId('result-title')
    .evaluateAll((els) => els.map((e) => e.getAttribute('href')))) {
    expect(href?.startsWith('https://en.wikipedia.org/wiki/')).toBe(true);
  }

  // No element was built from any payload: no autolinked URL, no markdown, no HTML.
  await expectNoInjectedElements(page.locator('main'));
  await expect(answer.getByTestId('answer-text').locator('*')).toHaveCount(0);
  await expect(answer.locator('a[href^="http"]')).toHaveCount(0);
  await expect(page.locator('main a[href="https://evil.example"]')).toHaveCount(0);
  await expectNoScriptRan(page);
  expect(dialogs()).toBe(0);
});
