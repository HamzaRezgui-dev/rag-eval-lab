import { expect, test } from '@playwright/test';
import { QID } from './support/helpers';

// Ask smoke through the real web, api and ml, with the deterministic fake llama-server
// (`ask` project, E2E_FAKE_LLM=1, stack started with docker-compose.fake-llm.yml).
// A dataset question always generates (no relevance gate), so this does not depend on
// the gate thresholds. The fake answers with the title of passage [1] and cites [1, 2].
// The full Ask journeys (citations, not supported, gate stop, XSS) build on this setup.

interface SseEvent {
  event: string;
  data: Record<string, unknown>;
}

function parseSse(text: string): SseEvent[] {
  return text
    .split('\n\n')
    .filter((f) => f.startsWith('event: '))
    .map((f) => {
      const [head, data] = f.split('\n');
      return { event: head.slice('event: '.length), data: JSON.parse(data.slice('data: '.length)) };
    });
}

test('an ask streams through web -> api -> fake llm: events in order, valid citations', async ({
  request,
}) => {
  const q = await request.get(`/api/questions/${QID}`);
  expect(q.status()).toBe(200);
  const { text } = (await q.json()) as { text: string };

  const res = await request.post('/api/ask', {
    headers: { 'content-type': 'application/json' },
    data: JSON.stringify({ question: text, config: 'dense', k: 3, questionId: QID }),
  });
  expect(res.status()).toBe(200);
  expect(res.headers()['content-type']).toContain('text/event-stream');
  const events = parseSse(await res.text());
  const names = events.map((e) => e.event);

  // accepted, retrieval, generating, then several tokens, then exactly one done.
  expect(names.slice(0, 3)).toEqual(['accepted', 'retrieval', 'generating']);
  const tokens = events.filter((e) => e.event === 'token');
  expect(tokens.length, 'answer arrives in several token events').toBeGreaterThan(1);
  expect(names.at(-1)).toBe('done');
  expect(names.filter((n) => n === 'error')).toEqual([]);

  const retrieval = events[1].data as { results: { chunkId: number; title: string }[] };
  const done = events.at(-1)!.data as {
    outcome: string;
    answer: string;
    citations: number[];
    passagesInPrompt: number[];
    gold?: { answer: string };
    timings: { promptTokens: number | null; genTokens: number | null };
  };
  expect(done.outcome).toBe('answered');
  // The streamed tokens are the answer, and the fake's answer is passage [1]'s title.
  expect(tokens.map((t) => t.data.delta).join('')).toBe(done.answer);
  expect(done.answer).toBe(retrieval.results[0].title);
  expect(done.citations.length).toBeGreaterThan(0);
  for (const c of done.citations) expect(done.passagesInPrompt).toContain(c);
  expect(done.gold?.answer).toBeTruthy();
  // llama.cpp's own timings from the final chunk (the fake's fixed values).
  expect(done.timings.promptTokens).toBe(321);
  expect(done.timings.genTokens).toBe(19);
});

test('web passes the stream through as it comes: not compressed, not buffered', async ({
  page,
  request,
}) => {
  const q = await request.get(`/api/questions/${QID}`);
  const { text } = (await q.json()) as { text: string };
  const body = JSON.stringify({ question: text, config: 'dense', k: 3, questionId: QID });

  // A client that offers gzip and br still gets an uncompressed stream (compress: false
  // in next.config.ts; Next's gzip would hold chunks back).
  const offered = await request.post('/api/ask', {
    headers: { 'content-type': 'application/json', 'accept-encoding': 'gzip, deflate, br' },
    data: body,
  });
  expect(offered.status()).toBe(200);
  expect(offered.headers()['content-encoding']).toBeUndefined();
  expect(offered.headers()['cache-control']).toBe('no-cache, no-transform');
  await offered.body();

  // The browser's own reader, timing each chunk. The fake llm sends its JSON output in
  // 16 pieces 40 ms apart (apps/api/test/fake-llm/server.ts); the first answer text is
  // in one of the first 4 pieces (`{"answer": "` is 12 characters) and done follows the
  // last piece, so when nothing between api and the browser buffers, done arrives at
  // least 12 x 40 = 480 ms after the first token. A buffered body comes in one piece.
  // Slowness anywhere only widens the gap.
  await page.goto('/ask');
  const chunks = await page.evaluate(async (payload) => {
    const res = await fetch('/api/ask', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: payload,
    });
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    const out: { at: number; text: string }[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return out;
      out.push({ at: performance.now(), text: decoder.decode(value, { stream: true }) });
    }
  }, body);
  const firstToken = chunks.find((c) => c.text.includes('event: token'));
  const done = chunks.find((c) => c.text.includes('event: done'));
  expect(firstToken, 'a token event arrived').toBeDefined();
  expect(done, 'the done event arrived').toBeDefined();
  expect(chunks.length, 'the body arrived in several reads').toBeGreaterThan(3);
  expect(done!.at - firstToken!.at, 'ms between the first token and done').toBeGreaterThanOrEqual(
    300,
  );
});

test('the Ask page shows the streamed answer and its cited passages', async ({ page }) => {
  await page.goto(`/ask?qid=${QID}`);
  await expect(page.getByTestId('ask-picked')).toContainText(QID);
  await page.getByTestId('ask-config').selectOption('dense');
  await page.getByTestId('ask-submit').click();

  const answer = page.getByTestId('answer-text');
  await expect(answer).toBeVisible();
  await expect(answer).not.toBeEmpty();
  const citations = page.getByTestId('citation');
  await expect(citations.first()).toBeVisible();
  expect(await citations.count()).toBeGreaterThan(0);
  await expect(page.getByTestId('citation-invalid')).toHaveCount(0);
  await expect(page.getByTestId('ask-gold')).toBeVisible();
  await expect(page.getByTestId('ask-submit')).toBeEnabled();
});
