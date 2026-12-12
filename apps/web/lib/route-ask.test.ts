import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET, POST } from '@/app/api/[...path]/route';
import {
  ASK_TIMEOUTS,
  DEFAULT_TIMEOUTS,
  resolveUpstream,
  upstreamTimeouts,
} from '@/lib/proxy-rules';

/**
 * POST /api/ask through the web route handler (threat model CFG-7, DOS-3, DOS-14,
 * DOS-17; system-design 4.5): same POST checks as /api/search, the SSE body streamed
 * event by event, no 10 s cut, a 5 s limit for the headers, a 125 s cap, and the
 * browser's disconnect forwarded to api. Timers are faked, so "30 s" runs instantly.
 */
const HOST = 'demo.example';
const upstream = vi.fn<typeof fetch>();
const ASK = JSON.stringify({ question: 'Who directed Alien?', config: 'dense' });
const enc = new TextEncoder();

beforeEach(() => {
  upstream.mockReset();
  vi.stubGlobal('fetch', upstream);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function postAsk(
  opts: { body?: BodyInit; headers?: Record<string, string>; signal?: AbortSignal } = {},
) {
  return POST(
    new Request(`http://${HOST}/api/ask`, {
      method: 'POST',
      headers: { host: HOST, 'content-type': 'application/json', ...opts.headers },
      body: opts.body ?? ASK,
      signal: opts.signal,
    }),
  );
}

const sseHeaders = {
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-cache, no-transform',
  'x-request-id': 'r-1',
  'x-accel-buffering': 'no',
  'set-cookie': 'a=b',
};

/** An api stand-in: one `token` event every `everyMs`, `n` times, then `done`. The
 * returned `signal` getter exposes the AbortSignal web passed to fetch. */
function streamingUpstream(n: number, everyMs: number) {
  let signal: AbortSignal | undefined;
  let sent = 0;
  let closed = false;
  upstream.mockImplementation((_url, init) => {
    signal = init?.signal ?? undefined;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        const tick = () => {
          if (closed) return;
          if (sent === n) {
            c.enqueue(enc.encode('event: done\ndata: {"outcome":"answered"}\n\n'));
            closed = true;
            c.close();
            return;
          }
          sent += 1;
          c.enqueue(enc.encode(`event: token\ndata: {"delta":"t${sent}"}\n\n`));
          setTimeout(tick, everyMs);
        };
        signal?.addEventListener('abort', () => {
          if (closed) return;
          closed = true;
          c.error(signal?.reason);
        });
        c.enqueue(enc.encode('event: accepted\ndata: {}\n\n'));
        setTimeout(tick, everyMs);
      },
    });
    return Promise.resolve(new Response(body, { status: 200, headers: sseHeaders }));
  });
  return {
    signal: () => signal,
    sent: () => sent,
  };
}

/** Reads the response body while fake time advances; records each chunk's time. */
async function readWhileAdvancing(res: Response, stepMs: number, maxMs: number) {
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const chunks: { at: number; text: string }[] = [];
  let ended: 'eof' | 'error' | null = null;
  const t0 = Date.now();
  const loop = (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          ended = 'eof';
          return;
        }
        chunks.push({ at: Date.now() - t0, text: new TextDecoder().decode(value) });
      }
    } catch {
      ended = 'error';
    }
  })();
  for (let t = 0; t < maxMs && ended === null; t += stepMs) {
    await vi.advanceTimersByTimeAsync(stepMs);
  }
  await loop;
  return {
    chunks,
    ended: ended as 'eof' | 'error' | null,
    text: chunks.map((c) => c.text).join(''),
  };
}

describe('allowlist and checks', () => {
  it('POST /api/ask maps to the fixed upstream path, no query allowed', () => {
    expect(resolveUpstream('POST', '/api/ask', '')).toEqual({ ok: true, upstreamPath: '/api/ask' });
    expect(resolveUpstream('POST', '/api/ask', '?stream=0')).toEqual({ ok: false, status: 400 });
    expect(resolveUpstream('GET', '/api/ask', '')).toEqual({ ok: false, status: 404 });
    expect(resolveUpstream('POST', '/api/ask/', '')).toEqual({ ok: false, status: 404 });
  });

  it('its timeouts differ from the JSON default (CFG-7)', () => {
    expect(upstreamTimeouts('/api/ask')).toEqual({ headersMs: 5_000, totalMs: 125_000 });
    expect(upstreamTimeouts('/api/search')).toEqual({ headersMs: 10_000, totalMs: 10_000 });
    expect(ASK_TIMEOUTS.totalMs).toBeGreaterThan(120_000); // api's deadline always wins
    expect(DEFAULT_TIMEOUTS.totalMs).toBe(10_000);
  });

  it.each([
    ['text/plain', { 'content-type': 'text/plain' }, 415],
    ['foreign Origin', { origin: 'https://evil.example' }, 403],
    ['cross-site fetch', { 'sec-fetch-site': 'cross-site' }, 403],
    ['declared body > 16 KB', { 'content-length': '16385' }, 413],
  ])('%s -> %i without calling api', async (_name, headers, status) => {
    const res = await postAsk({ headers });
    expect(res.status).toBe(status);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('a 17 KB body -> 413 without calling api', async () => {
    const res = await postAsk({ body: JSON.stringify({ question: 'x'.repeat(17 * 1024) }) });
    expect(res.status).toBe(413);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('GET /api/ask -> 404', async () => {
    const res = await GET(new Request(`http://${HOST}/api/ask`, { headers: { host: HOST } }));
    expect(res.status).toBe(404);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('forwards the exact body with web-chosen headers; SSE headers come back, others not', async () => {
    streamingUpstream(0, 10);
    const res = await postAsk({
      headers: {
        accept: 'text/event-stream',
        'x-forwarded-for': '203.0.113.9, 198.51.100.7',
        'x-client-ip': '203.0.113.9',
        cookie: 's=1',
      },
    });
    const [url, init] = upstream.mock.calls[0];
    expect(url).toBe('http://api:3001/api/ask');
    expect(new TextDecoder().decode(init?.body as Uint8Array)).toBe(ASK);
    const h = init?.headers as Headers;
    expect(h.get('x-client-ip')).toBe('198.51.100.7');
    expect(h.get('accept')).toBe('text/event-stream');
    expect(h.get('cookie')).toBeNull();
    expect(res.headers.get('content-type')).toBe('text/event-stream; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('no-cache, no-transform');
    expect(res.headers.get('x-request-id')).toBe('r-1');
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(res.headers.get('content-length')).toBeNull();
    await res.body?.cancel();
  });

  it('a refusal from api (429 + Retry-After) passes through as JSON', async () => {
    upstream.mockResolvedValueOnce(
      Response.json(
        { code: 'ask_in_progress', message: 'm' },
        { status: 429, headers: { 'retry-after': '5' } },
      ),
    );
    const res = await postAsk();
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('5');
    expect(await res.json()).toEqual({ code: 'ask_in_progress', message: 'm' });
  });
});

describe('streaming (CFG-7, system-design 4.5)', () => {
  it('one event every 200 ms for 30 s: events arrive one by one and the stream outlives 10 s', async () => {
    vi.useFakeTimers();
    const api = streamingUpstream(150, 200); // 150 tokens x 200 ms = 30 s
    const res = await postAsk();
    expect(res.status).toBe(200);
    const r = await readWhileAdvancing(res, 100, 40_000);
    expect(r.ended).toBe('eof');
    expect(api.signal()?.aborted).toBe(false);
    expect(r.text).toContain('data: {"delta":"t1"}');
    expect(r.text).toContain('data: {"delta":"t150"}');
    expect(r.text.endsWith('event: done\ndata: {"outcome":"answered"}\n\n')).toBe(true);
    // not buffered: the first token reached the reader long before api finished
    const first = r.chunks.find((c) => c.text.includes('"t1"'));
    const last = r.chunks.find((c) => c.text.includes('event: done'));
    expect(first!.at).toBeLessThan(1_000);
    expect(last!.at).toBeGreaterThanOrEqual(30_000);
    expect(r.chunks.length).toBeGreaterThan(100);
  });

  it('a JSON route keeps the 10 s total limit (a long body is cut there)', async () => {
    vi.useFakeTimers();
    const api = streamingUpstream(150, 200);
    const res = await POST(
      new Request(`http://${HOST}/api/search`, {
        method: 'POST',
        headers: { host: HOST, 'content-type': 'application/json' },
        body: ASK,
      }),
    );
    const r = await readWhileAdvancing(res, 100, 40_000);
    expect(r.ended).toBe('error');
    expect(api.signal()?.aborted).toBe(true);
    expect(r.chunks.at(-1)!.at).toBeLessThanOrEqual(10_000);
  });

  it('no response headers within 5 s -> 502, and the upstream request is aborted', async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    upstream.mockImplementation(
      (_u, init) =>
        new Promise<Response>((_resolve, reject) => {
          signal = init?.signal ?? undefined;
          signal?.addEventListener('abort', () => reject(signal?.reason));
        }),
    );
    const pending = postAsk();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(2);
    const res = await pending;
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({
      code: 'api_unavailable',
      message: 'The API is unavailable, retry shortly.',
    });
    expect(signal?.aborted).toBe(true);
  });

  it('a stream that never ends is cut at 125 s, not before', async () => {
    vi.useFakeTimers();
    const api = streamingUpstream(10_000, 1_000);
    const res = await postAsk();
    const r = await readWhileAdvancing(res, 1_000, 200_000);
    expect(r.ended).toBe('error');
    expect(api.signal()?.aborted).toBe(true);
    const lastAt = r.chunks.at(-1)!.at;
    expect(lastAt).toBeGreaterThanOrEqual(120_000);
    expect(lastAt).toBeLessThanOrEqual(125_000);
  });
});

describe('cancellation reaches api (DOS-3, DOS-17)', () => {
  it('the browser cancels the body: the upstream fetch is aborted', async () => {
    vi.useFakeTimers();
    const api = streamingUpstream(100, 200);
    const res = await postAsk();
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    await reader.read();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(api.signal()?.aborted).toBe(false);
    await reader.cancel('client gone');
    expect(api.signal()?.aborted).toBe(true);
    const sentAtCancel = api.sent();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(api.sent()).toBe(sentAtCancel); // api's stream was torn down
  });

  it('the request signal aborts (connection closed): the upstream fetch is aborted', async () => {
    vi.useFakeTimers();
    const api = streamingUpstream(100, 200);
    const client = new AbortController();
    const res = await postAsk({ signal: client.signal });
    expect(res.status).toBe(200);
    await vi.advanceTimersByTimeAsync(1_000);
    client.abort();
    expect(api.signal()?.aborted).toBe(true);
  });
});
