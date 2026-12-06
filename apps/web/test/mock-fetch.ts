import { vi } from 'vitest';

export type Handler = (url: URL, init: RequestInit | undefined) => Response | Promise<Response>;

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

/** Stub global fetch with one handler; returns the mock to inspect calls. Relative URLs
 * resolve against jsdom's location, like in the browser. */
export function mockFetch(handler: Handler) {
  const fn = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost:3000');
    return Promise.resolve(handler(url, init));
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}

/** Calls as [METHOD, path+query] pairs. */
export function calls(fn: ReturnType<typeof mockFetch>): [string, string][] {
  return fn.mock.calls.map(([input, init]) => {
    const u = new URL(String(input), 'http://localhost:3000');
    return [(init?.method ?? 'GET').toUpperCase(), `${u.pathname}${u.search}`];
  });
}
