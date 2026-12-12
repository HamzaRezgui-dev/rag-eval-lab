import { loadConfig } from '../config';
import { LlmClient, LlmError, type LlmEvent, parseLlamaFrame } from './llm.client';

const config = loadConfig({ LLM_URL: 'http://llm:8080', LLM_API_KEY: 'k'.repeat(32) });

function sse(frames: string[], opts: { delayMs?: number; error?: Error } = {}): Response {
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async start(ctrl) {
      for (const f of frames) {
        if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
        ctrl.enqueue(enc.encode(f));
      }
      if (opts.error) ctrl.error(opts.error);
      else ctrl.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

const chunk = (content: string) =>
  `data: {"choices":[{"finish_reason":null,"index":0,"delta":{"content":${JSON.stringify(content)}}}]}\n\n`;
const final =
  'data: {"choices":[{"finish_reason":"stop","index":0,"delta":{}}],"system_fingerprint":"b13119-d26407674",' +
  '"timings":{"cache_n":3,"prompt_n":97,"prompt_ms":1146.5,"prompt_per_second":84.6,"predicted_n":15,"predicted_ms":996.9,"predicted_per_second":14.04}}\n\n';

async function collect(client: LlmClient, signal = new AbortController().signal, idle = 1000) {
  const out: LlmEvent[] = [];
  for await (const e of client.stream({}, signal, idle)) out.push(e);
  return out;
}

describe('parseLlamaFrame', () => {
  it('reads pings, progress, deltas and the final chunk with llama timings', () => {
    expect(parseLlamaFrame(':')).toEqual([{ type: 'ping' }]);
    expect(parseLlamaFrame('data: [DONE]')).toBe('done');
    expect(
      parseLlamaFrame(
        'data: {"choices":[{"delta":{"role":"assistant","content":null}}],"prompt_progress":{"total":97,"processed":40}}',
      ),
    ).toEqual([{ type: 'progress', processed: 40, total: 97 }]);
    expect(parseLlamaFrame(chunk('{"'))).toEqual([{ type: 'delta', content: '{"' }]);
    expect(parseLlamaFrame(final.trim())).toEqual([
      {
        type: 'final',
        finishReason: 'stop',
        build: 'b13119-d26407674',
        timings: {
          promptN: 97,
          promptMs: 1146.5,
          promptPerSecond: 84.6,
          predictedN: 15,
          predictedMs: 996.9,
          predictedPerSecond: 14.04,
          cacheN: 3,
        },
      },
    ]);
  });

  it('error frames and garbage are errors', () => {
    expect(parseLlamaFrame('data: {"error":{"code":500}}')).toEqual({ error: true });
    expect(parseLlamaFrame('data: not json')).toEqual({ error: true });
  });
});

describe('LlmClient.stream: failure classes (DOS-12)', () => {
  const make = (fetchFn: typeof fetch) => new LlmClient(config, fetchFn);

  it('a normal stream, split across arbitrary chunk boundaries', async () => {
    const all = `:\n\n${chunk('{"answer":"x"')}${chunk(',"citations":[]}')}${final}data: [DONE]\n\n`;
    const parts = [all.slice(0, 7), all.slice(7, 60), all.slice(60, 61), all.slice(61)];
    const c = make(() => Promise.resolve(sse(parts)));
    const evs = await collect(c);
    expect(evs.map((e) => e.type)).toEqual(['ping', 'delta', 'delta', 'final']);
  });

  it('sends the key as a bearer header, never in the URL or body', async () => {
    const f = jest.fn(() => Promise.resolve(sse([final, 'data: [DONE]\n\n'])));
    await collect(make(f as never));
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://llm:8080/v1/chat/completions');
    expect((init.headers as Record<string, string>).authorization).toBe(`Bearer ${'k'.repeat(32)}`);
    expect(typeof init.body).toBe('string');
    expect(init.body as string).not.toContain('k'.repeat(32));
  });

  it.each([
    [
      'connection refused',
      () =>
        Promise.reject(
          Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }),
        ),
      'unavailable',
      true,
    ],
    ['HTTP 500', () => Promise.resolve(new Response('{}', { status: 500 })), 'server_error', true],
    [
      'HTTP 503 loading',
      () => Promise.resolve(new Response('{}', { status: 503 })),
      'server_error',
      true,
    ],
    [
      'HTTP 401 key mismatch',
      () => Promise.resolve(new Response('{}', { status: 401 })),
      'server_error',
      true,
    ],
    [
      'HTTP 400 our request',
      () => Promise.resolve(new Response('{}', { status: 400 })),
      'bad_request',
      false,
    ],
    ['stream without final chunk', () => Promise.resolve(sse([chunk('{"')])), 'ended_early', true],
    [
      '[DONE] without final chunk',
      () => Promise.resolve(sse([chunk('{"'), 'data: [DONE]\n\n'])),
      'ended_early',
      true,
    ],
    [
      'error event mid-stream',
      () => Promise.resolve(sse([chunk('{"'), 'data: {"error":{"message":"x"}}\n\n'])),
      'server_error',
      true,
    ],
    [
      'socket reset mid-stream',
      () => Promise.resolve(sse([chunk('{"')], { error: new TypeError('terminated') })),
      'unavailable',
      true,
    ],
  ])('%s -> %s (counts: %s)', async (_n, f, failure, counts) => {
    const err = await collect(make(f as never)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmError);
    expect((err as LlmError).failure).toBe(failure);
    expect((err as LlmError).counts).toBe(counts);
  });

  it('silence longer than the idle timeout is a stall; pings keep it alive', async () => {
    const silent = () =>
      Promise.resolve(
        new Response(new ReadableStream({ start: () => undefined }), { status: 200 }),
      );
    const err = await collect(make(silent as never), undefined, 50).catch((e: unknown) => e);
    expect((err as LlmError).failure).toBe('stalled');

    const pinging = () =>
      Promise.resolve(sse([':\n\n', ':\n\n', ':\n\n', final, 'data: [DONE]\n\n'], { delayMs: 30 }));
    const evs = await collect(make(pinging), undefined, 50);
    expect(evs.filter((e) => e.type === 'ping')).toHaveLength(3);
  });

  it('a caller abort is not an LlmError (never counted)', async () => {
    const ctrl = new AbortController();
    const slow = (_u: string, init: RequestInit) =>
      new Promise<Response>((_r, reject) =>
        init.signal?.addEventListener('abort', () =>
          reject(new DOMException('aborted', 'AbortError')),
        ),
      );
    const p = collect(make(slow as never), ctrl.signal, 10_000).catch((e: unknown) => e);
    ctrl.abort();
    const err = await p;
    expect(err).not.toBeInstanceOf(LlmError);
  });

  it('requestsProcessing reads the Prometheus gauge', async () => {
    const metrics = '# HELP x\nllamacpp:requests_processing 1\nllamacpp:requests_deferred 0\n';
    const c = make(() => Promise.resolve(new Response(metrics)));
    expect(await c.requestsProcessing()).toBe(1);
  });
});
