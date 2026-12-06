import { describe, expect, it } from 'vitest';
import {
  checkPost,
  clientIpFromXff,
  downstreamResponseHeaders,
  readCapped,
  resolveUpstream,
  upstreamRequestHeaders,
} from './proxy-rules';

describe('resolveUpstream (EXP-6)', () => {
  it.each([
    ['POST', '/api/search', '', '/api/search'],
    ['GET', '/api/questions', '?type=bridge&random=true', '/api/questions?type=bridge&random=true'],
    ['GET', '/api/questions', '?page=3&subset=ci', '/api/questions?page=3&subset=ci'],
    [
      'GET',
      '/api/questions/5adde3a45542997545bbbdc2',
      '',
      '/api/questions/5adde3a45542997545bbbdc2',
    ],
    ['GET', '/api/health', '', '/health'],
  ])('%s %s%s -> %s', (method, path, search, expected) => {
    expect(resolveUpstream(method, path, search)).toEqual({ ok: true, upstreamPath: expected });
  });

  it.each([
    ['POST', '/api/internal/answer'],
    ['POST', '/internal/answer'],
    ['POST', '/api/%2e%2e/internal/answer'],
    ['POST', '/api/%252e%252e/internal/answer'],
    ['POST', '/api/search/../../internal/answer'],
    ['POST', '/api/search%2F..%2Finternal'],
    ['POST', '/api//search'],
    ['POST', '/api/search/'],
    ['GET', '/api/search'],
    ['POST', '/api/questions'],
    ['DELETE', '/api/questions'],
    ['GET', '/api/questions/..%2F..%2Fhealth'],
    ['GET', '/api/questions/5ADDE3A45542997545BBBDC2'],
    ['GET', '/api/docs'],
    ['GET', '/api/health/live'],
    ['POST', '/api/runs'],
  ])('refuses %s %s with 404', (method, path) => {
    expect(resolveUpstream(method, path, '')).toEqual({ ok: false, status: 404 });
  });

  it.each([
    '?type=bridge&type=comparison',
    '?q=free+text',
    '?type=other',
    '?page=0',
    '?page=1%27',
    '?random=1',
  ])('refuses query %s with 400', (search) => {
    expect(resolveUpstream('GET', '/api/questions', search)).toEqual({ ok: false, status: 400 });
  });

  it('refuses any query string on routes that take none', () => {
    expect(resolveUpstream('POST', '/api/search', '?debug=1')).toEqual({ ok: false, status: 400 });
  });
});

const RUN = '0b6f3c4e-1d2a-4f5b-9c8d-7e6f5a4b3c2d';
const RUN2 = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';

describe('resolveUpstream: eval lab routes (M3, EXP-6)', () => {
  it.each([
    ['/api/runs', '', '/api/runs'],
    [
      '/api/runs',
      '?kind=retrieval&subset=dev2000&page=500&pageSize=50',
      '/api/runs?kind=retrieval&subset=dev2000&page=500&pageSize=50',
    ],
    ['/api/runs/latest', '', '/api/runs/latest'],
    ['/api/runs/latest', '?subset=full', '/api/runs/latest?subset=full'],
    [`/api/runs/${RUN}`, '', `/api/runs/${RUN}`],
    [`/api/runs/compare`, `?ids=${RUN},${RUN2}`, `/api/runs/compare?ids=${RUN}%2C${RUN2}`],
    [`/api/runs/compare`, `?ids=${RUN}%2C${RUN2}`, `/api/runs/compare?ids=${RUN}%2C${RUN2}`],
    [`/api/runs/${RUN}/results`, '', `/api/runs/${RUN}/results`],
    [
      `/api/runs/${RUN}/results`,
      '?type=bridge&missed=both&k=20&page=2&pageSize=1',
      `/api/runs/${RUN}/results?type=bridge&missed=both&k=20&page=2&pageSize=1`,
    ],
  ])('GET %s%s -> %s', (path, search, expected) => {
    expect(resolveUpstream('GET', path, search)).toEqual({ ok: true, upstreamPath: expected });
  });

  it.each([
    ['POST', `/api/runs/${RUN}`],
    ['GET', `/api/runs/${RUN.toUpperCase()}`],
    ['GET', '/api/runs/not-a-uuid'],
    ['GET', `/api/runs/${RUN}x`],
    ['GET', `/api/runs/${RUN}/results/`],
    ['GET', `/api/runs/${RUN}/questions`],
    ['GET', `/api/runs/${RUN}%2Fresults`],
    ['GET', `/api/runs/${RUN}/..%2F..%2Finternal%2Fanswer`],
    ['GET', '/api/runs/latest/'],
    ['GET', '/api/runs/compare/x'],
    ['GET', `/api/runs/latest/${RUN}`],
  ])('refuses %s %s with 404', (method, path) => {
    expect(resolveUpstream(method, path, '')).toEqual({ ok: false, status: 404 });
  });

  it.each([
    ['/api/runs', '?page=0'],
    ['/api/runs', '?page=501'],
    ['/api/runs', '?pageSize=51'],
    ['/api/runs', '?pageSize=0'],
    ['/api/runs', '?kind=all'],
    ['/api/runs', '?subset=dev2000&subset=ci'],
    ['/api/runs/latest', '?subset=other'],
    ['/api/runs/latest', '?kind=retrieval'],
    ['/api/runs/compare', ''.concat('?ids=', RUN)],
    ['/api/runs/compare', `?ids=${RUN},${RUN2},${RUN}`],
    ['/api/runs/compare', `?ids=${RUN.toUpperCase()},${RUN2}`],
    ['/api/runs/compare', `?ids=${RUN}&ids=${RUN2}`],
    [`/api/runs/${RUN}`, '?debug=1'],
    [`/api/runs/${RUN}/results`, '?k=0'],
    [`/api/runs/${RUN}/results`, '?k=21'],
    [`/api/runs/${RUN}/results`, '?missed=none'],
    [`/api/runs/${RUN}/results`, '?type=yes'],
    [`/api/runs/${RUN}/results`, '?pageSize=100'],
  ])('refuses GET %s%s with 400', (path, search) => {
    expect(resolveUpstream('GET', path, search)).toEqual({ ok: false, status: 400 });
  });
});

describe('clientIpFromXff (DOS-1)', () => {
  it('takes the rightmost entry, the peer seen by the last proxy', () => {
    expect(clientIpFromXff('203.0.113.9, 198.51.100.7')).toBe('198.51.100.7');
    expect(clientIpFromXff('198.51.100.7')).toBe('198.51.100.7');
    expect(clientIpFromXff('1.2.3.4, 5.6.7.8, 2001:db8::1')).toBe('2001:db8::1');
  });

  it('ignores a forged leftmost entry', () => {
    expect(clientIpFromXff('203.0.113.9, 192.0.2.44')).not.toBe('203.0.113.9');
  });

  it.each([null, '', 'garbage', '203.0.113.9, not-an-ip', '1.2.3.4,'])(
    'returns null for %p',
    (v) => {
      expect(clientIpFromXff(v)).toBeNull();
    },
  );
});

describe('upstreamRequestHeaders', () => {
  it('overwrites a client-sent X-Client-IP and drops everything not allowlisted', () => {
    const incoming = new Headers({
      'content-type': 'application/json',
      accept: 'application/json',
      'x-client-ip': '203.0.113.9',
      'x-forwarded-for': '203.0.113.9, 198.51.100.7',
      'x-real-ip': '203.0.113.9',
      authorization: 'Bearer stolen',
      cookie: 'a=b',
      'x-request-id': 'client-chosen',
    });
    const out = upstreamRequestHeaders(incoming, '198.51.100.7', 'rid');
    expect(Object.fromEntries(out.entries())).toEqual({
      accept: 'application/json',
      'content-type': 'application/json',
      'x-client-ip': '198.51.100.7',
      'x-request-id': 'rid',
    });
  });

  it('sends no X-Client-IP at all when the client IP is unknown', () => {
    const out = upstreamRequestHeaders(new Headers({ 'x-client-ip': '203.0.113.9' }), null, 'r');
    expect(out.has('x-client-ip')).toBe(false);
  });
});

describe('downstreamResponseHeaders', () => {
  it('forwards an allowlist only', () => {
    const out = downstreamResponseHeaders(
      new Headers({
        'content-type': 'application/json',
        'retry-after': '3',
        'x-powered-by': 'Express',
        'set-cookie': 'x=y',
        'content-length': '10',
      }),
    );
    expect(Object.fromEntries(out.entries())).toEqual({
      'cache-control': 'no-store',
      'content-type': 'application/json',
      'retry-after': '3',
    });
  });
});

describe('checkPost (CSRF-1)', () => {
  const base = { 'content-type': 'application/json' };
  it('accepts same-origin JSON', () => {
    expect(checkPost(new Headers({ ...base, origin: 'https://x.dev' }), 'x.dev')).toEqual({
      ok: true,
    });
    expect(checkPost(new Headers(base), 'x.dev')).toEqual({ ok: true });
    expect(
      checkPost(new Headers({ 'content-type': 'application/json; charset=utf-8' }), 'x.dev'),
    ).toEqual({ ok: true });
  });

  it.each(['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data', ''])(
    'rejects content-type %p with 415',
    (ct) => {
      expect(checkPost(new Headers({ 'content-type': ct }), 'x.dev')).toMatchObject({
        status: 415,
      });
    },
  );

  it('rejects a foreign Origin and cross-site fetches with 403', () => {
    expect(
      checkPost(new Headers({ ...base, origin: 'https://evil.example' }), 'x.dev'),
    ).toMatchObject({ status: 403 });
    expect(checkPost(new Headers({ ...base, origin: 'null' }), 'x.dev')).toMatchObject({
      status: 403,
    });
    expect(
      checkPost(new Headers({ ...base, 'sec-fetch-site': 'cross-site' }), 'x.dev'),
    ).toMatchObject({ status: 403 });
  });

  it('rejects a declared body over 16 KB with 413', () => {
    expect(checkPost(new Headers({ ...base, 'content-length': '20000' }), 'x.dev')).toMatchObject({
      status: 413,
    });
  });
});

describe('readCapped', () => {
  const stream = (bytes: number) =>
    new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < bytes; i += 1000) c.enqueue(new Uint8Array(Math.min(1000, bytes - i)));
        c.close();
      },
    });

  it('reads bodies under the cap and refuses larger ones (no Content-Length trust)', async () => {
    expect((await readCapped(stream(5000), 16384))?.byteLength).toBe(5000);
    expect(await readCapped(stream(20000), 16384)).toBeNull();
  });
});

describe('edge cases (added by the M1 test pass)', () => {
  it.each([
    ['?page=9999', true],
    ['?page=10000', false],
    ['?page=01', false],
    ['?type=', false],
    ['?type=BRIDGE', false],
    ['?', true],
    ['?ty%70e=bridge', true], // decoded key is still checked against the allowlist
    ['?type=bridge%00', false],
  ])('GET /api/questions%s allowed: %s', (search, allowed) => {
    expect(resolveUpstream('GET', '/api/questions', search).ok).toBe(allowed);
  });

  it('takes no query on the question detail route', () => {
    expect(
      resolveUpstream('GET', '/api/questions/5adde3a45542997545bbbdc2', '?type=bridge'),
    ).toEqual({ ok: false, status: 400 });
  });

  it.each(['HEAD', 'PUT', 'OPTIONS', 'post', 'get'])('refuses method %s', (method) => {
    expect(resolveUpstream(method, '/api/search', '').ok).toBe(false);
    expect(resolveUpstream(method, '/api/health', '').ok).toBe(false);
  });

  it('reads bracketed IPv6 from X-Forwarded-For and trims whitespace', () => {
    expect(clientIpFromXff('203.0.113.9, [2001:db8::1]')).toBe('2001:db8::1');
    expect(clientIpFromXff('203.0.113.9,   198.51.100.7  ')).toBe('198.51.100.7');
  });

  it.each(['198.51.100.7:443', '[2001:db8::1', 'unknown', '203.0.113.9, '])(
    'returns null for unusable rightmost entry %p',
    (v) => {
      expect(clientIpFromXff(v)).toBeNull();
    },
  );

  it('accepts exactly 16 KB declared and refuses one byte more', () => {
    const ct = { 'content-type': 'application/json' };
    expect(checkPost(new Headers({ ...ct, 'content-length': '16384' }), 'x.dev')).toEqual({
      ok: true,
    });
    expect(checkPost(new Headers({ ...ct, 'content-length': '16385' }), 'x.dev')).toMatchObject({
      status: 413,
    });
  });

  it('compares Origin by host, including the port', () => {
    const ct = { 'content-type': 'application/json' };
    const at = (origin: string, host: string | null) =>
      checkPost(new Headers({ ...ct, origin }), host).ok;
    expect(at('https://x.dev:443', 'x.dev')).toBe(true); // default port is dropped
    expect(at('http://x.dev:3000', 'x.dev:3000')).toBe(true);
    expect(at('http://x.dev:3001', 'x.dev:3000')).toBe(false);
    expect(at('https://x.dev.evil.example', 'x.dev')).toBe(false);
    expect(at('https://sub.x.dev', 'x.dev')).toBe(false);
    expect(at('https://x.dev', null)).toBe(false);
    expect(at('not a url', 'x.dev')).toBe(false);
  });

  it('allows same-origin and user-initiated Sec-Fetch-Site values', () => {
    const ct = { 'content-type': 'application/json' };
    for (const v of ['same-origin', 'none']) {
      expect(checkPost(new Headers({ ...ct, 'sec-fetch-site': v }), 'x.dev').ok).toBe(true);
    }
  });

  it('checks the media type case-insensitively but exactly', () => {
    const at = (ct: string) => checkPost(new Headers({ 'content-type': ct }), 'x.dev').ok;
    expect(at('Application/JSON')).toBe(true);
    expect(at('application/json-patch+json')).toBe(false);
    expect(at('application/jsonx')).toBe(false);
    expect(at('text/json')).toBe(false);
  });

  it('readCapped: exactly max bytes pass, max + 1 fail', async () => {
    const once = (n: number) =>
      new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new Uint8Array(n));
          c.close();
        },
      });
    expect((await readCapped(once(16384), 16384))?.byteLength).toBe(16384);
    expect(await readCapped(once(16385), 16384)).toBeNull();
    expect((await readCapped(null, 16384))?.byteLength).toBe(0);
  });

  it('readCapped cancels an endless body instead of draining it', async () => {
    let cancelled = false;
    let pulls = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(c) {
        pulls += 1;
        c.enqueue(new Uint8Array(1000));
      },
      cancel() {
        cancelled = true;
      },
    });
    expect(await readCapped(endless, 16384)).toBeNull();
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThan(20);
  });

  it('keeps an upstream Cache-Control instead of forcing no-store', () => {
    const out = downstreamResponseHeaders(new Headers({ 'cache-control': 'max-age=60' }));
    expect(out.get('cache-control')).toBe('max-age=60');
  });
});

describe('path normalization the allowlist relies on (N5)', () => {
  const resolved = (path: string) => new URL(`http://h${path}`).pathname;

  it.each([
    ['/api/%2e%2e/internal/answer', '/internal/answer'],
    ['/api/../internal/answer', '/internal/answer'],
    ['/api/questions/%2e%2e/search', '/api/search'],
    ['/api/./search', '/api/search'],
  ])('URL parsing resolves dot segments: %s -> %s', (raw, expected) => {
    expect(resolved(raw)).toBe(expected);
  });

  it.each(['/api/%252e%252e/internal/answer', '/api/search%2F..%2Finternal', '/api//search'])(
    'what stays encoded or doubled fails the allowlist: %s',
    (raw) => {
      expect(resolveUpstream('POST', resolved(raw), '')).toEqual({ ok: false, status: 404 });
    },
  );

  it('a resolved traversal only reaches what the allowlist already allows', () => {
    expect(resolveUpstream('POST', resolved('/api/%2e%2e/internal/answer'), '')).toEqual({
      ok: false,
      status: 404,
    });
    expect(resolveUpstream('POST', resolved('/api/questions/%2e%2e/search'), '')).toEqual({
      ok: true,
      upstreamPath: '/api/search',
    });
  });
});
