import { NextResponse, type NextRequest } from 'next/server';

// Per-request nonce CSP (XSS-2), following the pinned Next.js 16.5 guide. This is a
// header helper only, not a security boundary: the /api allowlist is in the route handler.
export function proxy(request: NextRequest) {
  const nonce = Buffer.from(crypto.randomUUID()).toString('base64');
  const isDev = process.env.NODE_ENV === 'development';
  const csp = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${isDev ? " 'unsafe-eval'" : ''}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('x-nonce', nonce);
  requestHeaders.set('Content-Security-Policy', csp);
  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set('Content-Security-Policy', csp);
  return response;
}

export const config = {
  // The Next.js guide also skips requests with a prefetch header. We do not: any client can
  // send one, and would get a page without a CSP (security report I-1).
  // The exclusions are exact on purpose: a bare `api` prefix also skipped the HTML 404 pages
  // of /api and /api-nope. There is no favicon file, so /favicon.ico is a 404 page as well.
  matcher: ['/((?!api/|healthz$|_next/static/|_next/image$).*)'],
};
