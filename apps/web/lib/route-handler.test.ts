import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET as healthz } from '@/app/healthz/route';
import { GET, HEAD, POST } from '@/app/api/[...path]/route';

/**
 * The /api route handler wired end to end with a mocked upstream fetch (threat model
 * EXP-6, CSRF-1, DOS-1). Every refusal must happen without calling api.
 */
const HOST = 'demo.example';
const upstream = vi.fn<typeof fetch>();

beforeEach(() => {
  upstream.mockReset();
  // A fresh Response per call, as a real fetch gives (the handler reads its body stream).
  upstream.mockImplementation(() =>
    Promise.resolve(
      new Response('{"ok":true}', {
        status: 200,
        headers: { 'content-type': 'application/json', 'set-cookie': 'a=b', 'x-powered-by': 'x' },
      }),
    ),
  );
  vi.stubGlobal('fetch', upstream);
});
afterEach(() => vi.unstubAllGlobals());

const post = (path: string, body: BodyInit | null, headers: Record<string, string> = {}) =>
  POST(
    new Request(`http://${HOST}${path}`, {
      method: 'POST',
      headers: { host: HOST, 'content-type': 'application/json', ...headers },
      body,
      // @ts-expect-error -- Node needs duplex for stream bodies; not in the DOM types
      duplex: 'half',
    }),
  );
const get = (path: string, headers: Record<string, string> = {}) =>
  GET(new Request(`http://${HOST}${path}`, { headers: { host: HOST, ...headers } }));

const question = JSON.stringify({ question: 'Who directed Alien?', config: 'fts' });

describe('refusals never reach api', () => {
  it.each([
    '/api/internal/answer',
    '/api/%2e%2e/internal/answer',
    '/api/search/..%2F..%2Finternal%2Fanswer',
    '/api/runs',
    '/api/questions',
  ])('POST %s -> 404', async (path) => {
    const res = await post(path, question);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ code: 'not_found', message: 'Not found.' });
    expect(upstream).not.toHaveBeenCalled();
  });

  it.each([
    '/api/search',
    '/api/health/live',
    '/api/questions/1%27%20OR%201=1',
    '/api/runs/latest/../../internal/answer',
    '/api/runs/%2e%2e/%2e%2e/internal/answer',
    '/api/runs/0b6f3c4e-1d2a-4f5b-9c8d-7e6f5a4b3c2d%2Fresults',
    '/api/runs/1%27%20OR%201=1',
  ])('GET %s -> 404', async (path) => {
    expect((await get(path)).status).toBe(404);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('GET with an unknown query parameter -> 400', async () => {
    const res = await get('/api/questions?type=bridge&debug=1');
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      code: 'invalid_request',
      message: 'Request validation failed.',
    });
    expect(upstream).not.toHaveBeenCalled();
  });

  it('text/plain -> 415', async () => {
    const res = await post('/api/search', question, { 'content-type': 'text/plain' });
    expect(res.status).toBe(415);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('foreign Origin -> 403, even with a JSON body', async () => {
    const res = await post('/api/search', question, { origin: 'https://evil.example' });
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('cross_site_forbidden');
    expect(upstream).not.toHaveBeenCalled();
  });

  it('a streamed body over 16 KB without Content-Length -> 413', async () => {
    const chunk = new Uint8Array(4096).fill(0x61);
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        pulled += 1;
        c.enqueue(chunk); // endless: the handler must stop reading
      },
    });
    const res = await post('/api/search', body);
    expect(res.status).toBe(413);
    expect(upstream).not.toHaveBeenCalled();
    expect(pulled).toBeLessThan(10);
  });

  it('a declared Content-Length over 16 KB -> 413 before reading', async () => {
    const res = await post('/api/search', question, { 'content-length': '16385' });
    expect(res.status).toBe(413);
    expect(upstream).not.toHaveBeenCalled();
  });
});

describe('HEAD is refused (security report H-1)', () => {
  // Called with a request, as Next does, although the handler ignores it.
  const head = HEAD as (req: Request) => Response;

  it.each(['/api/runs', '/api/health', '/api/questions?type=bridge', '/api/internal/answer'])(
    'HEAD %s -> 405 with Allow and no body, api never called',
    (path) => {
      const res = head(new Request(`http://${HOST}${path}`, { method: 'HEAD' }));
      expect(res.status).toBe(405);
      expect(res.headers.get('allow')).toBe('GET, POST');
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(res.body).toBeNull();
      expect(upstream).not.toHaveBeenCalled();
    },
  );
});

describe('what reaches api', () => {
  it('forwards the exact body to the fixed upstream path with web-chosen headers', async () => {
    const res = await post('/api/search', question, {
      origin: `https://${HOST}`,
      'x-forwarded-for': '203.0.113.9, 198.51.100.7',
      'x-client-ip': '203.0.113.9',
      'x-request-id': 'client-chosen',
      cookie: 'session=1',
      authorization: 'Bearer x',
    });
    expect(res.status).toBe(200);
    expect(upstream).toHaveBeenCalledTimes(1);
    const [url, init] = upstream.mock.calls[0];
    expect(url).toBe('http://api:3001/api/search');
    expect(init?.method).toBe('POST');
    expect(init?.redirect).toBe('manual');
    expect(new TextDecoder().decode(init?.body as Uint8Array)).toBe(question);
    const h = init?.headers as Headers;
    expect(h.get('x-client-ip')).toBe('198.51.100.7');
    expect(h.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
    expect(h.get('cookie')).toBeNull();
    expect(h.get('authorization')).toBeNull();
  });

  it('dot segments are resolved before the allowlist, so they only reach allowlisted routes', async () => {
    await post('/api/questions/%2e%2e/search', question);
    expect(upstream.mock.calls[0][0]).toBe('http://api:3001/api/search');
  });

  it('maps /api/health to the api readiness endpoint, re-encoding the query', async () => {
    await get('/api/health');
    await get('/api/questions?type=bridge&page=2');
    expect(upstream.mock.calls.map((c) => c[0])).toEqual([
      'http://api:3001/health',
      'http://api:3001/api/questions?type=bridge&page=2',
    ]);
  });

  it('forwards the eval lab routes to the same fixed paths, query re-encoded', async () => {
    const id = '0b6f3c4e-1d2a-4f5b-9c8d-7e6f5a4b3c2d';
    const id2 = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
    await get('/api/runs?subset=dev2000&kind=retrieval');
    await get('/api/runs/latest?subset=dev2000');
    await get(`/api/runs/compare?ids=${id},${id2}`);
    await get(`/api/runs/${id}`);
    await get(`/api/runs/${id}/results?type=bridge&missed=one&k=10&page=2`);
    expect(upstream.mock.calls.map((c) => [c[0], c[1]?.method])).toEqual([
      ['http://api:3001/api/runs?subset=dev2000&kind=retrieval', 'GET'],
      ['http://api:3001/api/runs/latest?subset=dev2000', 'GET'],
      [`http://api:3001/api/runs/compare?ids=${id}%2C${id2}`, 'GET'],
      [`http://api:3001/api/runs/${id}`, 'GET'],
      [`http://api:3001/api/runs/${id}/results?type=bridge&missed=one&k=10&page=2`, 'GET'],
    ]);
  });

  it('refuses an out-of-range eval lab query without calling api', async () => {
    const id = '0b6f3c4e-1d2a-4f5b-9c8d-7e6f5a4b3c2d';
    expect((await get(`/api/runs/${id}/results?k=99`)).status).toBe(400);
    expect((await get('/api/runs?pageSize=1000')).status).toBe(400);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('passes status and Retry-After back, strips other upstream headers', async () => {
    upstream.mockResolvedValueOnce(
      new Response('{"code":"rate_limited","message":"m"}', {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': '42', 'set-cookie': 'a' },
      }),
    );
    const res = await post('/api/search', question);
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('42');
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('answers 502 with a fixed body when api is unreachable', async () => {
    upstream.mockRejectedValueOnce(new TypeError('fetch failed: connect ECONNREFUSED 10.0.0.5'));
    const res = await get('/api/health');
    expect(res.status).toBe(502);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({
      code: 'api_unavailable',
      message: 'The API is unavailable, retry shortly.',
    });
    expect(text).not.toContain('10.0.0.5');
  });
});

describe('/healthz (liveness)', () => {
  it('is 200 without calling api', async () => {
    upstream.mockRejectedValue(new Error('api down'));
    const res = healthz();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
    expect(upstream).not.toHaveBeenCalled();
  });
});
