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
    ['GET', '/api/runs'],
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
