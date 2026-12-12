import { isIP } from 'node:net';

/**
 * The web -> api proxy allowlist (threat model EXP-6, CSRF-1, DOS-1).
 * Pure functions, unit tested; the route handler only wires them to fetch.
 */

export const MAX_BODY_BYTES = 16 * 1024;

type Method = 'GET' | 'POST';

interface RouteRule {
  method: Method;
  pattern: RegExp;
  upstream: (m: RegExpExecArray) => string;
  query?: Record<string, RegExp>;
}

// Matched against `new URL(request.url).pathname`. WHATWG URL parsing has already resolved
// dot segments, including percent-encoded ones (`..`, `%2e%2e`, `.`), so a traversal
// attempt arrives here as the path it resolves to and must still match an allowlisted
// rule (e.g. /api/questions/%2e%2e/search becomes /api/search). Anything that stays
// encoded (`%2F`, `%252e`), `//`, or an unknown segment fails to match and gets a 404 from
// web without calling api. Pinned in proxy-rules.test.ts and route-handler.test.ts.
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const SUBSET = /^(ci|dev2000|gen200|full)$/;
const PAGE = /^([1-9][0-9]?|[1-4][0-9]{2}|500)$/; // 1..500
const PAGE_SIZE = /^([1-9]|[1-4][0-9]|50)$/; // 1..50

const RULES: RouteRule[] = [
  { method: 'POST', pattern: /^\/api\/search$/, upstream: () => '/api/search' },
  // Ask (M4): server-sent events, same POST checks and 16 KB cap; its own timeouts
  // (upstreamTimeouts below, threat model CFG-7). No query parameters.
  { method: 'POST', pattern: /^\/api\/ask$/, upstream: () => '/api/ask' },
  {
    method: 'GET',
    pattern: /^\/api\/questions$/,
    upstream: () => '/api/questions',
    query: {
      type: /^(bridge|comparison)$/,
      subset: /^(ci|dev2000|gen200|full)$/,
      random: /^(true|false)$/,
      page: /^[1-9][0-9]{0,3}$/,
    },
  },
  {
    method: 'GET',
    pattern: /^\/api\/questions\/([0-9a-f]{24})$/,
    upstream: (m) => `/api/questions/${m[1]}`,
  },
  { method: 'GET', pattern: /^\/api\/health$/, upstream: () => '/health' },
  // Eval lab (M3), read-only. Bounds mirror api's DTOs (openapi.json): page <= 500,
  // pageSize <= 50, k 1..20. Run ids: lowercase UUIDs only (api lowercases anyway).
  {
    method: 'GET',
    pattern: /^\/api\/runs$/,
    upstream: () => '/api/runs',
    query: { kind: /^(retrieval|generation)$/, subset: SUBSET, page: PAGE, pageSize: PAGE_SIZE },
  },
  {
    method: 'GET',
    pattern: /^\/api\/runs\/latest$/,
    upstream: () => '/api/runs/latest',
    query: { subset: SUBSET },
  },
  {
    method: 'GET',
    pattern: /^\/api\/runs\/compare$/,
    upstream: () => '/api/runs/compare',
    query: { ids: new RegExp(`^${UUID},${UUID}$`) },
  },
  {
    method: 'GET',
    pattern: new RegExp(`^/api/runs/(${UUID})$`),
    upstream: (m) => `/api/runs/${m[1]}`,
  },
  {
    method: 'GET',
    pattern: new RegExp(`^/api/runs/(${UUID})/results$`),
    upstream: (m) => `/api/runs/${m[1]}/results`,
    query: {
      type: /^(bridge|comparison)$/,
      missed: /^(one|both)$/,
      k: /^([1-9]|1[0-9]|20)$/,
      page: PAGE,
      pageSize: PAGE_SIZE,
    },
  },
];

export type Resolution = { ok: true; upstreamPath: string } | { ok: false; status: 400 | 404 };

/** Map a public method + raw path + query to the fixed upstream path, or refuse. */
export function resolveUpstream(method: string, rawPath: string, search: string): Resolution {
  const rule = RULES.find((r) => r.method === method && r.pattern.test(rawPath));
  if (!rule) return { ok: false, status: 404 };
  const m = rule.pattern.exec(rawPath) as RegExpExecArray;
  let path = rule.upstream(m);
  const params = new URLSearchParams(search);
  const out = new URLSearchParams();
  for (const [key, value] of params) {
    const allowed = rule.query?.[key];
    if (!allowed || !allowed.test(value) || out.has(key)) return { ok: false, status: 400 };
    out.set(key, value);
  }
  const qs = out.toString();
  if (qs) path += `?${qs}`;
  return { ok: true, upstreamPath: path };
}

export interface UpstreamTimeouts {
  /** Until api's response headers arrive. */
  headersMs: number;
  /** Whole exchange, body included (a streamed body is cut at this point). */
  totalMs: number;
}

/** JSON routes: 10 s for everything, body included (unchanged since M1). */
export const DEFAULT_TIMEOUTS: UpstreamTimeouts = { headersMs: 10_000, totalMs: 10_000 };

/**
 * /api/ask streams for up to api's 120 s ask deadline (threat model CFG-7, DOS-14). The
 * headers come fast (api opens the stream right after admission), so 5 s for them; then
 * no cut before 125 s, so api's own deadline and its final `error` event always win.
 */
export const ASK_TIMEOUTS: UpstreamTimeouts = { headersMs: 5_000, totalMs: 125_000 };

/** Timeouts for a resolved upstream path (resolveUpstream's output). */
export function upstreamTimeouts(upstreamPath: string): UpstreamTimeouts {
  return upstreamPath === '/api/ask' ? ASK_TIMEOUTS : DEFAULT_TIMEOUTS;
}

/**
 * Client IP for rate limiting: the RIGHTMOST X-Forwarded-For entry, i.e. the peer that
 * the last proxy in front of web (Traefik in production) saw. Leftmost entries and
 * X-Real-Ip can be forged by the client and are never used. Returns null if absent or
 * not an IP (api then puts the request in its strict shared bucket).
 */
export function clientIpFromXff(xff: string | null): string | null {
  if (!xff) return null;
  const parts = xff.split(',');
  const last = parts[parts.length - 1]?.trim() ?? '';
  const v = last.startsWith('[') && last.includes(']') ? last.slice(1, last.indexOf(']')) : last;
  return isIP(v) ? v : null;
}

const FORWARDED_REQUEST_HEADERS = ['content-type', 'accept'];

/**
 * Headers sent to api: an allowlist from the client, plus X-Client-IP and X-Request-Id
 * set by web. Client-sent X-Client-IP, authorization, cookie, etc. are dropped.
 */
export function upstreamRequestHeaders(
  incoming: Headers,
  clientIp: string | null,
  requestId: string,
): Headers {
  const out = new Headers();
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const v = incoming.get(name);
    if (v) out.set(name, v);
  }
  if (clientIp) out.set('x-client-ip', clientIp);
  out.set('x-request-id', requestId);
  return out;
}

const FORWARDED_RESPONSE_HEADERS = ['content-type', 'retry-after', 'cache-control', 'x-request-id'];

export function downstreamResponseHeaders(upstream: Headers): Headers {
  const out = new Headers();
  for (const name of FORWARDED_RESPONSE_HEADERS) {
    const v = upstream.get(name);
    if (v) out.set(name, v);
  }
  if (!out.has('cache-control')) out.set('cache-control', 'no-store');
  return out;
}

export type PostCheck = { ok: true } | { ok: false; status: 403 | 413 | 415; code: string };

/**
 * Cross-site abuse checks for POST (CSRF-1): JSON only, same origin only.
 * `host` is the Host header of the request (the public host behind Traefik).
 */
export function checkPost(headers: Headers, host: string | null): PostCheck {
  const contentType = (headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  if (contentType !== 'application/json') {
    return { ok: false, status: 415, code: 'unsupported_media_type' };
  }
  if (headers.get('sec-fetch-site') === 'cross-site') {
    return { ok: false, status: 403, code: 'cross_site_forbidden' };
  }
  const origin = headers.get('origin');
  if (origin !== null) {
    let originHost: string | null = null;
    try {
      originHost = new URL(origin).host;
    } catch {
      originHost = null;
    }
    if (!host || originHost !== host) {
      return { ok: false, status: 403, code: 'cross_site_forbidden' };
    }
  }
  const length = Number(headers.get('content-length') ?? '0');
  if (Number.isFinite(length) && length > MAX_BODY_BYTES) {
    return { ok: false, status: 413, code: 'payload_too_large' };
  }
  return { ok: true };
}

/** Read at most `max` bytes of a request body; null if it is larger. */
export async function readCapped(body: ReadableStream<Uint8Array> | null, max: number) {
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}
