import { unstable_doesMiddlewareMatch as doesProxyMatch } from 'next/experimental/testing/server';
import { NextRequest } from 'next/server';
import { describe, expect, it } from 'vitest';
import { config, proxy } from '@/proxy';

/** The nonce CSP (XSS-2) must be on every page response, whatever the client sends. */
const matches = (url: string, headers: Record<string, string> = {}) =>
  doesProxyMatch({ config, url, headers });

describe('which requests get the CSP', () => {
  const pages = ['/', '/ask', '/eval', '/eval/compare'];

  it.each(pages)('%s, plain request', (url) => {
    expect(matches(url)).toBe(true);
  });

  // Security report I-1: these headers used to switch the CSP off.
  it.each(pages)('%s, with prefetch headers', (url) => {
    expect(matches(url, { purpose: 'prefetch' })).toBe(true);
    expect(matches(url, { 'next-router-prefetch': '1' })).toBe(true);
  });

  // These answer with the HTML 404 page, which needs the CSP like any other page.
  it.each(['/api', '/api-nope', '/healthzz', '/healthz/nope', '/favicon.ico', '/nope'])(
    '%s, a 404 page',
    (url) => {
      expect(matches(url)).toBe(true);
    },
  );

  it.each(['/api/runs', '/healthz', '/_next/static/chunks/a.js', '/_next/image?url=x'])(
    '%s is skipped',
    (url) => {
      expect(matches(url)).toBe(false);
    },
  );
});

describe('the CSP header', () => {
  const cspFor = (headers: Record<string, string> = {}) =>
    proxy(new NextRequest('http://demo.example/', { headers })).headers.get(
      'content-security-policy',
    );

  it('is set on a prefetch too, with a new nonce per request', () => {
    const nonce = /script-src 'self' 'nonce-([A-Za-z0-9+/=]+)' 'strict-dynamic';/;
    const a = nonce.exec(cspFor({ purpose: 'prefetch' }) ?? '')?.[1];
    const b = nonce.exec(cspFor() ?? '')?.[1];
    expect(a).toBeTruthy();
    expect(b).toBeTruthy();
    expect(a).not.toBe(b);
  });
});
