import { randomUUID } from 'node:crypto';
import {
  MAX_BODY_BYTES,
  checkPost,
  clientIpFromXff,
  downstreamResponseHeaders,
  readCapped,
  resolveUpstream,
  upstreamRequestHeaders,
} from '@/lib/proxy-rules';

// Route handler, not rewrites(): the allowlist lives here, not in middleware/proxy
// (CVE-2025-29927 showed middleware is not a security boundary). Node runtime, never cached.
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const API_URL = (process.env.API_URL ?? 'http://api:3001').replace(/\/+$/, '');
const UPSTREAM_TIMEOUT_MS = 10_000;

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
  let upstream: Response;
  try {
    upstream = await fetch(`${API_URL}${resolved.upstreamPath}`, {
      method,
      headers,
      body: body as BodyInit | undefined,
      signal: AbortSignal.any([req.signal, AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)]),
      redirect: 'manual',
      cache: 'no-store',
    });
  } catch {
    return json(502, 'api_unavailable', 'The API is unavailable, retry shortly.');
  }
  // Stream the body through (needed for SSE in M4); only allowlisted headers.
  return new Response(upstream.body, {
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
