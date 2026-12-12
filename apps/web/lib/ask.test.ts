import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  accepted,
  answeredStream,
  doneAnswered,
  doneStored,
  errorEvent,
  fakeSse,
  frame,
  retrieval,
  SSE_HEADERS,
} from '@/test/ask-fixtures';
import { json, mockFetch } from '@/test/mock-fetch';
import { ApiError } from './api';
import {
  ASK_STREAM_ERROR_CODES,
  AskProtocolError,
  AskStreamEnded,
  askProblemText,
  hasModelAnswer,
  isNotInPassages,
  problemOf,
  streamAsk,
  toAskEvent,
  type AskEvent,
} from './ask';

afterEach(() => vi.unstubAllGlobals());

const BODY = { question: 'Were both directors?', config: 'dense' as const, k: 3 };

async function collect(text: string | (() => Response)) {
  const fn = mockFetch(() =>
    typeof text === 'string' ? new Response(text, { headers: SSE_HEADERS }) : text(),
  );
  const events: AskEvent[] = [];
  await streamAsk(BODY, (e) => events.push(e));
  return { fn, events };
}

describe('toAskEvent', () => {
  it('ignores unknown event names (XSS-3)', () => {
    expect(toAskEvent('message', '{}')).toBeNull();
    expect(toAskEvent('__proto__', '{}')).toBeNull();
    expect(toAskEvent('toString', '{}')).toBeNull();
  });

  it('rejects a known event whose payload is not JSON or not the documented shape', () => {
    expect(() => toAskEvent('token', 'alert(1)')).toThrow(AskProtocolError);
    expect(() => toAskEvent('token', '{"delta":1}')).toThrow(AskProtocolError);
    expect(() => toAskEvent('done', '{"outcome":"pwned","answer":"x"}')).toThrow(AskProtocolError);
    expect(() => toAskEvent('error', '{"code":"made_up","message":"x"}')).toThrow(AskProtocolError);
  });

  it('accepts every documented payload', () => {
    expect(toAskEvent('accepted', JSON.stringify(accepted))?.type).toBe('accepted');
    expect(toAskEvent('retrieval', JSON.stringify(retrieval))?.type).toBe('retrieval');
    expect(toAskEvent('done', JSON.stringify(doneAnswered))?.data).toEqual(doneAnswered);
    expect(toAskEvent('done', JSON.stringify(doneStored))?.data).toEqual(doneStored);
  });

  it('a stored answer must say where it comes from; no other outcome may claim to', () => {
    const { stored, ...noBlock } = doneStored;
    expect(() => toAskEvent('done', JSON.stringify(noBlock))).toThrow(AskProtocolError);
    const partial = { ...doneStored, stored: { ...stored, runId: 5 } };
    expect(() => toAskEvent('done', JSON.stringify(partial))).toThrow(AskProtocolError);
    const answeredWithBlock = { ...doneAnswered, stored };
    expect(() => toAskEvent('done', JSON.stringify(answeredWithBlock))).toThrow(AskProtocolError);
  });

  it('hasModelAnswer: answered and stored carry a model answer, the others do not', () => {
    expect(hasModelAnswer(doneAnswered)).toBe(true);
    expect(hasModelAnswer(doneStored)).toBe(true);
    expect(hasModelAnswer({ ...doneAnswered, outcome: 'low_relevance' })).toBe(false);
    expect(hasModelAnswer(null)).toBe(false);
  });
});

describe('streamAsk', () => {
  it('POSTs JSON to /api/ask and delivers the events in order', async () => {
    const { fn, events } = await collect(answeredStream(['ye', 's']));
    const [url, init] = fn.mock.calls[0];
    expect(String(url)).toBe('/api/ask');
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual(BODY);
    expect((init?.headers as Record<string, string>)['content-type']).toBe('application/json');
    expect(events.map((e) => e.type)).toEqual([
      'accepted',
      'retrieval',
      'generating',
      'token',
      'token',
      'done',
    ]);
  });

  it('stops at the terminal event and ignores anything after it', async () => {
    const tail = frame('token', { delta: 'forged' }) + frame('done', { ...doneAnswered });
    const { events } = await collect(answeredStream(['a']) + tail);
    expect(events.filter((e) => e.type === 'done')).toHaveLength(1);
    expect(events.at(-1)?.type).toBe('done');
  });

  it('error is terminal too', async () => {
    const text = frame('accepted', accepted) + frame('error', errorEvent('invalid_output'));
    const { events } = await collect(text);
    expect(events.map((e) => e.type)).toEqual(['accepted', 'error']);
  });

  it('a stream that ends without done or error rejects with AskStreamEnded', async () => {
    await expect(collect(frame('accepted', accepted))).rejects.toBeInstanceOf(AskStreamEnded);
  });

  it('a malformed known event rejects with AskProtocolError', async () => {
    await expect(collect('event: done\ndata: {not json}\n\n')).rejects.toBeInstanceOf(
      AskProtocolError,
    );
  });

  it('a refusal before the stream rejects with ApiError, code and Retry-After', async () => {
    mockFetch(() => json({ code: 'ask_in_progress', message: 'x' }, 429, { 'retry-after': '7' }));
    const err = await streamAsk(BODY, () => undefined).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(problemOf(err)).toEqual({ code: 'ask_in_progress', status: 429, retryAfterS: 7 });
  });

  it('a 200 that is not an event stream is treated as a refusal, not parsed', async () => {
    mockFetch(() => json({ code: 'weird' }, 200));
    const err = await streamAsk(BODY, () => undefined).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
  });

  it('a network failure becomes ApiError status 0', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new TypeError('fetch failed'))),
    );
    const err = await streamAsk(BODY, () => undefined).catch((e: unknown) => e);
    expect(problemOf(err)).toEqual({ code: 'network', status: 0, retryAfterS: null });
  });

  it('aborting the signal rejects with the AbortError and closes the stream', async () => {
    const ctrl = new AbortController();
    let sse: ReturnType<typeof fakeSse> | undefined;
    mockFetch((_url, init) => {
      sse = fakeSse(init?.signal);
      sse.send('accepted', accepted);
      return sse.response();
    });
    const events: string[] = [];
    const p = streamAsk(BODY, (e) => events.push(e.type), ctrl.signal);
    await vi.waitFor(() => expect(events).toEqual(['accepted']));
    ctrl.abort();
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
    expect(sse?.open).toBe(false);
  });
});

describe('askProblemText', () => {
  const codes = [
    ...ASK_STREAM_ERROR_CODES,
    'ask_in_progress',
    'ask_disabled',
    'rate_limited',
    'busy',
    'question_too_long',
    'question_mismatch',
    'corpus_unavailable',
    'stream_ended',
    'protocol',
    'network',
    'config_unavailable',
  ];

  it.each(codes)('%s has a fixed title and detail', (code) => {
    const t = askProblemText({ code, status: 503, retryAfterS: 5 });
    expect(t.title.length).toBeGreaterThan(3);
    expect(t.detail.length).toBeGreaterThan(10);
    expect(t.detail).not.toContain('API-MESSAGE');
  });

  it('ask_disabled means Ask is not enabled, whatever the headers say', () => {
    for (const retryAfterS of [null, 5]) {
      const t = askProblemText({ code: 'ask_disabled', status: 503, retryAfterS });
      expect(t.title).toBe('Ask is not enabled here');
      expect(t.retryable).toBe(false);
    }
  });

  it('fallback for an older api: 503 generator_unavailable without Retry-After means Ask is not enabled', () => {
    const off = askProblemText({ code: 'generator_unavailable', status: 503, retryAfterS: null });
    expect(off.title).toBe('Ask is not enabled here');
    expect(off.retryable).toBe(false);
    const down = askProblemText({ code: 'generator_unavailable', status: 503, retryAfterS: 5 });
    expect(down.title).toBe('The answer generator is unavailable');
    expect(down.detail).toContain('Retry in 5 s.');
    expect(down.retryable).toBe(true);
  });

  it('daily caps are not retryable and say when they reset, not a raw second count', () => {
    for (const code of ['daily_limit', 'daily_budget_reached']) {
      const t = askProblemText({ code, status: 429, retryAfterS: 40_000 });
      expect(t.retryable).toBe(false);
      expect(t.detail).toContain('midnight UTC');
      expect(t.detail).not.toContain('40000');
    }
  });

  it('long waits are shown in minutes', () => {
    expect(askProblemText({ code: 'busy', status: 503, retryAfterS: 300 }).detail).toContain(
      'about 5 min',
    );
  });
});

describe('isNotInPassages', () => {
  it.each(['not in the passages', 'Not in the passages.', '  NOT IN THE PASSAGES  '])('%s', (a) =>
    expect(isNotInPassages(a)).toBe(true),
  );
  it('does not match a real answer that contains the words', () => {
    expect(isNotInPassages('It is not in the passages, but yes')).toBe(false);
  });
});
