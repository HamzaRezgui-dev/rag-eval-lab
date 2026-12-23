import { randomUUID } from 'node:crypto';
import {
  MAX_BODY_BYTES,
  checkPost,
  clientIpFromXff,
  downstreamResponseHeaders,
  readCapped,
  resolveUpstream,
  upstreamRequestHeaders,
  upstreamTimeouts,
} from '@/lib/proxy-rules';

// Route handler, not rewrites(): the allowlist lives here, not in middleware/proxy
// (CVE-2025-29927 showed middleware is not a security boundary). Node runtime, never cached.
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const API_URL = (process.env.API_URL ?? 'http://api:3001').replace(/\/+$/, '');

/**
 * Passes api's body through chunk by chunk (no buffering, system-design 4.5) and ends
 * the exchange's timers when the body ends. If the browser goes away, Next cancels this
 * stream and the upstream fetch is aborted, so api sees the disconnect (DOS-3, DOS-17).
 */
function passThrough(
  src: ReadableStream<Uint8Array>,
  ctrl: AbortController,
  done: () => void,
): ReadableStream<Uint8Array> {
  const reader = src.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(out) {
      try {
        const { done: end, value } = await reader.read();
        if (end) {
          done();
          out.close();
        } else {
          out.enqueue(value);
        }
      } catch (err) {
        done();
        out.error(err);
      }
    },
    async cancel(reason) {
      done();
      ctrl.abort(reason);
      await reader.cancel(reason).catch(() => undefined);
    },
  });
}

function json(status: number, code: string, message: string): Response {
  return Response.json({ code, message }, { status, headers: { 'cache-control': 'no-store' } });
}

function rawPathOf(req: Request): { path: string; search: string } {
  // request.url keeps the path as received (percent-encoding intact).
  const u = new URL(req.url);
  return { path: u.pathname, search: u.search };
}

async function forward(req: Request, method: 'GET' | 'POST'): Promise<Response> {
  const { path, search } = rawPathOf(req);
  const resolved = resolveUpstream(method, path, search);
  if (!resolved.ok) {
    return resolved.status === 404
      ? json(404, 'not_found', 'Not found.')
      : json(400, 'invalid_request', 'Request validation failed.');
  }

  let body: Uint8Array | undefined;
  if (method === 'POST') {
    const check = checkPost(req.headers, req.headers.get('host'));
    if (!check.ok) return json(check.status, check.code, 'Request refused.');
    const read = await readCapped(req.body, MAX_BODY_BYTES);
    if (read === null) return json(413, 'payload_too_large', 'Request body too large.');
    body = read;
  }

  const requestId = randomUUID();
  const headers = upstreamRequestHeaders(
    req.headers,
    clientIpFromXff(req.headers.get('x-forwarded-for')),
    requestId,
  );
  // One signal for the upstream exchange: the browser left, the headers did not come in
  // time, or the route's total limit passed (10 s for JSON routes, 125 s for /api/ask,
  // threat model CFG-7).
  const timeouts = upstreamTimeouts(resolved.upstreamPath);
  const ctrl = new AbortController();
  const abort = (reason: unknown) => {
    if (!ctrl.signal.aborted) ctrl.abort(reason);
  };
  const onClientGone = () => abort(req.signal.reason);
  req.signal.addEventListener('abort', onClientGone, { once: true });
  if (req.signal.aborted) onClientGone();
  const headersTimer = setTimeout(
    () => abort(new DOMException('upstream headers timeout', 'TimeoutError')),
    timeouts.headersMs,
  );
  const totalTimer = setTimeout(
    () => abort(new DOMException('upstream timeout', 'TimeoutError')),
    timeouts.totalMs,
  );
  const done = () => {
    clearTimeout(headersTimer);
    clearTimeout(totalTimer);
    req.signal.removeEventListener('abort', onClientGone);
  };

  let upstream: Response;
  try {
    upstream = await fetch(`${API_URL}${resolved.upstreamPath}`, {
      method,
      headers,
      body: body as BodyInit | undefined,
      signal: ctrl.signal,
      redirect: 'manual',
      cache: 'no-store',
    });
  } catch {
    done();
    return json(502, 'api_unavailable', 'The API is unavailable, retry shortly.');
  }
  clearTimeout(headersTimer);
  if (!upstream.body) done();
  // Stream the body through (SSE for /api/ask); only allowlisted headers.
  return new Response(upstream.body ? passThrough(upstream.body, ctrl, done) : null, {
    status: upstream.status,
    headers: downstreamResponseHeaders(upstream.headers),
  });
}

export function GET(req: Request): Promise<Response> {
  return forward(req, 'GET');
}

export function POST(req: Request): Promise<Response> {
  return forward(req, 'POST');
}

/**
 * Without this export Next answers HEAD by running GET and dropping the streamed body,
 * which 16.5.0 kept in memory (security report H-1, GHSA-88fg-wmqf-r2vf). Nothing uses
 * HEAD on /api, so refuse it here and never call api.
 */
export function HEAD(): Response {
  return new Response(null, {
    status: 405,
    headers: { allow: 'GET, POST', 'cache-control': 'no-store' },
  });
}
