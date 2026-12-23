/** @vitest-environment jsdom */
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AskDoneEvent } from '@/lib/ask';
import {
  accepted,
  answeredStream,
  doneAbstained,
  doneAnswered,
  doneLowRelevance,
  doneNoPassages,
  doneStored,
  doneUncited,
  errorEvent,
  fakeSse,
  frame,
  generating,
  queued,
  retrieval,
  SSE_HEADERS,
} from '@/test/ask-fixtures';
import { QID, questionDetail, questionPage } from '@/test/fixtures';
import { json, mockFetch } from '@/test/mock-fetch';
import { AskApp } from './AskApp';

/**
 * The Ask page against a fake api: each /api/ask call gets a hand-driven SSE stream (or a
 * canned response), so every state is reached without a real llm.
 */

beforeEach(() => window.history.replaceState(null, '', '/ask'));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

type AskReply = Response | ((signal?: AbortSignal | null) => Response);

function setup(reply?: AskReply) {
  const streams: ReturnType<typeof fakeSse>[] = [];
  const signals: AbortSignal[] = [];
  const fn = mockFetch((url, init) => {
    if (url.pathname === '/api/ask') {
      if (init?.signal) signals.push(init.signal);
      if (reply) return typeof reply === 'function' ? reply(init?.signal) : reply;
      const s = fakeSse(init?.signal);
      streams.push(s);
      return s.response();
    }
    if (url.pathname === '/api/questions') return json(questionPage);
    if (url.pathname === `/api/questions/${QID}`) return json(questionDetail);
    return json({ code: 'not_found', message: 'x' }, 404);
  });
  const user = userEvent.setup();
  render(<AskApp />);
  return { fn, streams, signals, user };
}

const askBodies = (fn: ReturnType<typeof mockFetch>) =>
  fn.mock.calls
    .filter(([u]) => String(u) === '/api/ask')
    .map(([, init]) => JSON.parse(String(init?.body)) as Record<string, unknown>);

async function typeAndAsk(user: ReturnType<typeof userEvent.setup>, text = 'Were both directors?') {
  await user.type(screen.getByRole('textbox', { name: 'Question' }), text);
  await user.click(screen.getByRole('button', { name: 'Ask' }));
}

const sseText = (text: string) => new Response(text, { headers: SSE_HEADERS });
const doneStream = (done: AskDoneEvent, tokens: string[] = []) =>
  sseText(
    done.outcome === 'answered'
      ? answeredStream(tokens, done)
      : frame('accepted', accepted) + frame('retrieval', retrieval) + frame('done', done),
  );

describe('AskApp: streaming an answer', () => {
  it('shows the model note and labels the controls', () => {
    setup();
    expect(screen.getByTestId('ask-note').textContent).toMatch(
      /small open-weight model.*can be wrong.*crafted question can steer/,
    );
    expect(screen.getByRole('textbox', { name: 'Question' })).toBeTruthy();
    expect(screen.getByRole('combobox', { name: 'Retrieval' })).toBeTruthy();
    const k = screen.getByRole('combobox', { name: 'Passages' }) as HTMLSelectElement;
    expect(k.value).toBe('3');
    expect([...k.options].map((o) => o.value)).toEqual(['1', '2', '3', '4', '5']);
    expect((screen.getByRole('button', { name: 'Ask' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('streams tokens, disables the form while running, then shows a cited answer', async () => {
    const { fn, streams, user } = setup();
    await typeAndAsk(user);
    await waitFor(() => expect(streams).toHaveLength(1));
    const s = streams[0];

    // In progress: Ask disabled, input read-only, Cancel shown and focused.
    const askBtn = screen.getByRole('button', { name: 'Asking...' }) as HTMLButtonElement;
    expect(askBtn.disabled).toBe(true);
    expect(
      (screen.getByRole('textbox', { name: 'Question' }) as HTMLTextAreaElement).readOnly,
    ).toBe(true);
    expect(
      (screen.getByRole('button', { name: 'Random HotpotQA question' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('ask-cancel')));
    expect(screen.getByRole('status').textContent).toBe('Retrieving passages...');

    act(() => {
      s.send('accepted', accepted);
      s.send('retrieval', retrieval);
    });
    await screen.findByTestId('ask-passages');
    expect(screen.getAllByTestId('result')).toHaveLength(3);
    expect(screen.getByRole('status').textContent).toMatch(/3 passages retrieved in 12 ms/);

    act(() => s.send('queued', queued));
    await waitFor(() =>
      expect(screen.getByRole('status').textContent).toMatch(/position 2, about 14 s/),
    );

    act(() => s.send('generating', generating));
    await screen.findByTestId('answer-wait');
    expect(screen.getAllByTestId('in-prompt').map((e) => e.textContent)).toEqual([
      '[1] in prompt',
      '[2] in prompt',
      '[3] in prompt',
    ]);
    expect(screen.getAllByTestId('truncated')).toHaveLength(1);

    // Tokens: the visible text grows, the status region does not change per token.
    const statusBefore = screen.getByRole('status').textContent;
    act(() => s.send('token', { delta: 'ye' }));
    await waitFor(() => expect(screen.getByTestId('answer-text').textContent).toBe('ye'));
    act(() => s.send('token', { delta: 's' }));
    await waitFor(() => expect(screen.getByTestId('answer-text').textContent).toBe('yes'));
    expect(screen.getByRole('status').textContent).toBe(statusBefore);
    expect(screen.getByTestId('answer').getAttribute('aria-busy')).toBe('true');
    expect(screen.getByTestId('answer').getAttribute('aria-live')).toBeNull();

    act(() => s.send('done', doneAnswered));
    await waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/^Answer ready\./));
    expect(screen.getByRole('status').textContent).toContain('Answer: yes. Cites 2 passages.');
    expect(screen.getByTestId('answer-text').textContent).toBe('yes');
    expect(screen.getByTestId('answer').getAttribute('aria-busy')).toBe('false');
    expect(screen.getByTestId('answer-label').textContent).toMatch(/small local model/);
    expect(screen.getByTestId('ask-gold').textContent).toBe('HotpotQA gold answer: yes');
    // Focus moves from the vanished Cancel button to the answer heading.
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Answer' }));
    expect(screen.getByRole('button', { name: 'Ask' })).toBeTruthy();
    expect(screen.queryByTestId('ask-cancel')).toBeNull();

    const cites = screen.getAllByTestId('citation');
    expect(cites.map((c) => c.textContent)).toEqual(['[1] Delmer Daves', '[2] Jean-Pierre Jeunet']);
    expect(cites[0].getAttribute('href')).toBe('#ask-passage-11');
    expect(screen.getAllByTestId('cited-badge')).toHaveLength(2);

    expect(askBodies(fn)).toEqual([{ question: 'Were both directors?', config: 'dense', k: 3 }]);
  });

  it('a citation link focuses and highlights its passage, by keyboard too', async () => {
    const { user } = setup(sseText(answeredStream(['yes'])));
    await typeAndAsk(user);
    const cite = (await screen.findAllByTestId('citation'))[1];
    cite.focus();
    await user.keyboard('{Enter}');
    const passage = document.getElementById('ask-passage-12') as HTMLElement;
    expect(document.activeElement).toBe(passage);
    expect(passage.className).toContain('highlighted');
    expect(within(passage).getByTestId('result-title').textContent).toBe('Jean-Pierre Jeunet');
    expect(within(passage).getByTestId('result-text').textContent).toContain(
      'Jean-Pierre Jeunet is a test paragraph.',
    );
    // The URL never changes (no hash, no free text: PRIV-2).
    expect(window.location.hash).toBe('');
  });

  it('timing panel shows only the contract fields, with llama.cpp values as sent', async () => {
    const { user } = setup(sseText(answeredStream(['yes'])));
    await typeAndAsk(user);
    const panel = await screen.findByTestId('ask-timings');
    const rows = [...panel.querySelectorAll('[data-stage]')].map((r) => [
      r.getAttribute('data-stage'),
      r.querySelector('dd')?.textContent,
      r.getAttribute('data-source'),
    ]);
    expect(rows).toEqual([
      ['retrieval', '12 ms', 'ml-serve'],
      ['queue', '3.5 ms', 'api'],
      ['ttft', '4.66 s', 'api clock'],
      ['prompt', '366 tokens, 4.69 s, 78.1 tok/s', 'llama.cpp'],
      ['gen', '17 tokens, 1.57 s, 10.8 tok/s', 'llama.cpp'],
    ]);
  });

  it('a stage that did not run (null) is left out of the timing panel', async () => {
    const { user } = setup(doneStream(doneLowRelevance));
    await typeAndAsk(user);
    const panel = await screen.findByTestId('ask-timings');
    expect(
      [...panel.querySelectorAll('[data-stage]')].map((r) => r.getAttribute('data-stage')),
    ).toEqual(['retrieval']);
    expect(panel.textContent).toContain('The model did not run for this question.');
    expect(panel.textContent).not.toContain('llama.cpp');
  });

  it('cancel aborts the fetch, says so, and returns focus to the question', async () => {
    const { streams, signals, user } = setup();
    await typeAndAsk(user);
    await waitFor(() => expect(streams).toHaveLength(1));
    act(() => {
      streams[0].send('accepted', accepted);
      streams[0].send('retrieval', retrieval);
      streams[0].send('generating', generating);
      streams[0].send('token', { delta: 'ye' });
    });
    await screen.findByTestId('answer-text');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(signals[0].aborted).toBe(true);
    expect(streams[0].open).toBe(false);
    expect(screen.getByRole('status').textContent).toMatch(/^Stopped\./);
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Question' }));
    expect(screen.queryByTestId('answer')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect((screen.getByRole('button', { name: 'Ask' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('Escape is not needed: Cancel is a normal button reachable by Tab', async () => {
    const { streams, signals, user } = setup();
    await typeAndAsk(user);
    await waitFor(() => expect(streams).toHaveLength(1));
    expect(document.activeElement).toBe(screen.getByTestId('ask-cancel'));
    await user.keyboard('{Enter}');
    expect(signals[0].aborted).toBe(true);
  });
});

describe('AskApp: dataset questions', () => {
  it('a random dataset question is sent with its questionId; the URL carries only the id', async () => {
    const { fn, user } = setup(sseText(answeredStream(['yes'])));
    await user.click(screen.getByRole('button', { name: 'Random HotpotQA question' }));
    await screen.findByTestId('ask-picked');
    expect((screen.getByRole('textbox', { name: 'Question' }) as HTMLTextAreaElement).value).toBe(
      questionDetail.text,
    );
    expect(window.location.search).toBe(`?qid=${QID}`);
    await user.click(screen.getByRole('button', { name: 'Ask' }));
    await screen.findByTestId('answer-text');
    expect(askBodies(fn)).toEqual([
      { question: questionDetail.text, config: 'dense', k: 3, questionId: QID },
    ]);
  });

  it('editing the picked text turns it into free text: no questionId, no qid in the URL', async () => {
    const { fn, user } = setup(sseText(answeredStream(['yes'])));
    await user.click(screen.getByRole('button', { name: 'Random HotpotQA question' }));
    await screen.findByTestId('ask-picked');
    await user.type(screen.getByRole('textbox', { name: 'Question' }), ' Really');
    expect(window.location.search).toBe('');
    await user.click(screen.getByRole('button', { name: 'Ask' }));
    await screen.findByTestId('answer-text');
    expect(askBodies(fn)[0]).not.toHaveProperty('questionId');
    expect(window.location.href).not.toContain('Really');
  });

  it('a deep link /ask?qid= fills in the question without asking', async () => {
    window.history.replaceState(null, '', `/ask?qid=${QID}`);
    const { fn } = setup();
    await screen.findByTestId('ask-picked');
    expect(askBodies(fn)).toEqual([]);
  });

  it('sends the chosen config and k', async () => {
    const { fn, user } = setup(sseText(answeredStream(['yes'])));
    await user.selectOptions(screen.getByRole('combobox', { name: 'Retrieval' }), 'fts');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Passages' }), '5');
    await typeAndAsk(user);
    await screen.findByTestId('answer-text');
    expect(askBodies(fn)[0]).toMatchObject({ config: 'fts', k: 5 });
  });
});

describe('AskApp: stored answer once the daily budget is used up (DOS-13 (4))', () => {
  it('shows the stored answer with its citations, says it is stored and names the run', async () => {
    const { user } = setup(doneStream(doneStored));
    await typeAndAsk(user);
    const note = await screen.findByTestId('answer-stored');
    expect(note.textContent).toMatch(/Stored answer\..*generation budget for today/);
    expect(note.textContent).toMatch(/model was not run now/);
    expect(note.textContent).toContain('gen-dense-k3 (dev2000/gen200)');
    expect(screen.getByTestId('answer-text').textContent).toBe('yes');
    // citations resolve against the done event's passagesInPrompt (no generating event)
    expect(screen.getAllByTestId('citation').map((c) => c.textContent)).toEqual([
      expect.stringMatching(/^\[1\]/),
      expect.stringMatching(/^\[2\]/),
    ]);
    expect(screen.getAllByTestId('in-prompt')).toHaveLength(3);
    expect(screen.getByTestId('ask-gold').textContent).toContain('yes');
    expect(screen.getByTestId('ask-passages').textContent).toMatch(/model was not run now/);
    expect(screen.getByRole('status').textContent).toMatch(/Stored answer: yes\. Cites 2/);
    expect(screen.getByTestId('answer-label')).toBeTruthy();
  });

  it('a stored answer without valid citations is not shown as an answer either', async () => {
    const { user } = setup(doneStream({ ...doneStored, citations: [] }));
    await typeAndAsk(user);
    expect((await screen.findByTestId('answer-unsupported')).textContent).toMatch(
      /Not supported by the shown passages/,
    );
    expect(screen.getByTestId('answer-stored')).toBeTruthy();
    expect(screen.queryByTestId('answer-text')).toBeNull();
  });

  it('a generated answer has no stored note', async () => {
    const { user } = setup(doneStream(doneAnswered, ['yes']));
    await typeAndAsk(user);
    await screen.findByTestId('answer-text');
    expect(screen.queryByTestId('answer-stored')).toBeNull();
  });
});

describe('AskApp: no-answer states', () => {
  it('low_relevance: "No confident answer", passages still shown, no answer text', async () => {
    const { user } = setup(doneStream(doneLowRelevance));
    await typeAndAsk(user, 'Tell me a joke.');
    const box = await screen.findByTestId('answer-low-relevance');
    expect(box.textContent).toMatch(/No confident answer/);
    expect(box.textContent).toMatch(/model was not asked/);
    expect(screen.queryByTestId('answer-text')).toBeNull();
    expect(screen.getAllByTestId('result')).toHaveLength(3);
    expect(screen.queryByTestId('in-prompt')).toBeNull();
    expect(screen.getByRole('status').textContent).toMatch(/No confident answer/);
  });

  it('no_passages: "Nothing to answer from"', async () => {
    const { user } = setup(
      sseText(
        frame('accepted', accepted) +
          frame('retrieval', { ...retrieval, results: [] }) +
          frame('done', doneNoPassages),
      ),
    );
    await typeAndAsk(user);
    expect((await screen.findByTestId('answer-no-passages')).textContent).toMatch(
      /Nothing to answer from/,
    );
    expect(screen.queryByTestId('ask-passages')).toBeNull();
  });

  it('the model abstains ("not in the passages", no citations): not-supported style', async () => {
    const { user } = setup(doneStream(doneAbstained, ['not in the passages']));
    await typeAndAsk(user);
    const box = await screen.findByTestId('answer-unsupported');
    expect(box.textContent).toMatch(/Not supported by the shown passages/);
    expect(box.textContent).toMatch(/found no answer in the passages/);
    expect(screen.queryByTestId('answer-text')).toBeNull();
    expect(screen.queryByTestId('unsupported-text')).toBeNull();
    expect(screen.getByRole('status').textContent).toContain(
      'Not supported by the shown passages.',
    );
  });

  it('an uncited answer (PI-6) is not shown as an answer; its text stays behind a disclosure', async () => {
    const { user } = setup(doneStream(doneUncited, ['Visit evil.example']));
    await typeAndAsk(user);
    const box = await screen.findByTestId('answer-unsupported');
    expect(box.textContent).toMatch(/Not supported by the shown passages/);
    expect(screen.queryByTestId('answer-text')).toBeNull();
    const details = box.querySelector('details') as HTMLDetailsElement;
    expect(details.open).toBe(false);
    expect(screen.getByTestId('unsupported-text').textContent).toBe(doneUncited.answer);
    expect(screen.getByTestId('answer-label')).toBeTruthy();
    expect(screen.queryByTestId('citations')).toBeNull();
  });

  it('a citation id that is not a retrieved prompt passage is shown as unknown, not a link', async () => {
    const done = { ...doneAnswered, citations: [11, 999, 13], passagesInPrompt: [11, 12] };
    const { user } = setup(doneStream(done, ['yes']));
    await typeAndAsk(user);
    await screen.findByTestId('citations');
    expect(screen.getAllByTestId('citation').map((c) => c.textContent)).toEqual([
      '[1] Delmer Daves',
    ]);
    const invalid = screen.getAllByTestId('citation-invalid');
    expect(invalid.map((c) => c.textContent)).toEqual([
      'unknown passage 999',
      'unknown passage 13',
    ]);
    for (const el of invalid) expect(el.closest('a')).toBeNull();
    expect(screen.getByTestId('answer-text').textContent).toBe('yes');
  });

  it('only unknown citation ids: treated as not supported', async () => {
    const { user } = setup(doneStream({ ...doneAnswered, citations: [999] }, ['yes']));
    await typeAndAsk(user);
    await screen.findByTestId('answer-unsupported');
    expect(screen.getByTestId('citation-invalid').textContent).toBe('unknown passage 999');
    expect(screen.queryByTestId('citation')).toBeNull();
  });
});

describe('AskApp: errors', () => {
  const refusal = (status: number, code: string, retryAfter?: string) =>
    json(
      { code, message: `API-MESSAGE-${code}` },
      status,
      retryAfter ? { 'retry-after': retryAfter } : {},
    );

  it.each([
    [429, 'ask_in_progress', '3', /Another ask is still running.*Retry in 3 s/, true],
    [429, 'rate_limited', '20', /Too many asks.*Retry in 20 s/, true],
    [429, 'daily_limit', '40000', /Daily ask limit reached.*midnight UTC/, false],
    [503, 'daily_budget_reached', '40000', /Generation budget used up.*midnight UTC/, false],
    [503, 'ask_disabled', undefined, /Ask is not enabled here/, false],
    [503, 'generator_unavailable', undefined, /Ask is not enabled here/, false], // older api
    [503, 'generator_unavailable', '5', /answer generator is unavailable.*Retry in 5 s/, true],
    [503, 'busy', '10', /generator is busy.*Retry in 10 s/, true],
    [503, 'retrieval_unavailable', '5', /Retrieval is unavailable.*Retry in 5 s/, true],
    [422, 'question_too_long', undefined, /Question too long for the model/, false],
    [502, 'api_unavailable', undefined, /Ask failed.*temporarily unavailable/, true],
  ])('refused %i %s', async (status, code, retryAfter, text, retryable) => {
    const { user } = setup(refusal(status, code, retryAfter));
    await typeAndAsk(user);
    const alert = await screen.findByRole('alert');
    expect(alert.getAttribute('data-code')).toBe(code);
    expect(alert.textContent).toMatch(text);
    expect(alert.textContent).not.toContain('API-MESSAGE');
    expect(document.activeElement).toBe(alert);
    expect(!!within(alert).queryByRole('button', { name: 'Retry' })).toBe(retryable);
    expect(screen.queryByTestId('answer')).toBeNull();
  });

  it.each([
    ['retrieval_unavailable', 5, /Retrieval is unavailable.*Retry in 5 s/],
    ['generator_unavailable', 5, /answer generator is unavailable/],
    ['queue_timeout', 9, /Waited too long for the generator.*Retry in 9 s/],
    ['timeout', undefined, /The answer took too long/],
    ['truncated', undefined, /The answer was cut off/],
    ['invalid_output', undefined, /The model gave an invalid answer/],
    ['daily_budget_reached', 40000, /Generation budget used up/],
  ] as const)('stream error %s', async (code, retry, text) => {
    const { streams, user } = setup();
    await typeAndAsk(user);
    await waitFor(() => expect(streams).toHaveLength(1));
    act(() => {
      streams[0].send('accepted', accepted);
      streams[0].send('retrieval', retrieval);
      streams[0].send('generating', generating);
      streams[0].send('token', { delta: 'half an answ' });
    });
    await screen.findByTestId('answer-text');
    act(() => {
      streams[0].send('error', errorEvent(code, retry));
      streams[0].close();
    });
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(text);
    expect(alert.textContent).not.toContain('API-MESSAGE');
    expect(document.activeElement).toBe(alert);
    // The partial text is gone; the passages stay for context.
    expect(screen.queryByTestId('answer-text')).toBeNull();
    expect(screen.queryByText('half an answ')).toBeNull();
    expect(screen.getAllByTestId('result')).toHaveLength(3);
    expect((screen.getByRole('button', { name: 'Ask' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('focus is on the error as soon as it is shown, with no gap on <body>', async () => {
    const { streams, user } = setup();
    await typeAndAsk(user);
    await waitFor(() => expect(streams).toHaveLength(1));
    // Mutation callbacks run right after React's commit, before any later task.
    const focusWhenShown: (Element | null)[] = [];
    const observer = new MutationObserver(() => {
      if (focusWhenShown.length === 0 && screen.queryByRole('alert')) {
        focusWhenShown.push(document.activeElement);
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
    streams[0].send('error', errorEvent('daily_budget_reached', 40000));
    streams[0].close();
    const alert = await screen.findByRole('alert');
    observer.disconnect();
    expect(focusWhenShown).toEqual([alert]);
  });

  it('a stream that closes early is an error with Retry, and Retry asks again', async () => {
    const { fn, streams, user } = setup();
    await typeAndAsk(user);
    await waitFor(() => expect(streams).toHaveLength(1));
    act(() => {
      streams[0].send('accepted', accepted);
      streams[0].close();
    });
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/Connection closed early/);
    await user.click(within(alert).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(streams).toHaveLength(2));
    expect(askBodies(fn)).toHaveLength(2);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a malformed event is a protocol error, not a crash', async () => {
    const { user } = setup(sseText(frame('accepted', accepted) + 'event: done\ndata: {"x":1}\n\n'));
    await typeAndAsk(user);
    expect((await screen.findByRole('alert')).textContent).toMatch(/Unexpected response/);
  });

  it('a network failure', async () => {
    const { user } = setup(() => {
      throw new TypeError('fetch failed');
    });
    await typeAndAsk(user);
    expect((await screen.findByRole('alert')).textContent).toMatch(/Network error/);
  });
});
