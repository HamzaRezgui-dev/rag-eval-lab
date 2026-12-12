import { expect, test } from '@playwright/test';

// Threat model section 8 (M1) through the real Next.js server and the real api: the unit
// tests cover the same rules with a mocked framework and upstream.
const json = { 'content-type': 'application/json' };
const body = JSON.stringify({ question: 'Who directed Alien?', config: 'fts' });

test('internal and unknown paths are 404, other methods 405', async ({ request }) => {
  for (const path of ['/api/internal/answer', '/api/runs', '/api/questions/x/../../health']) {
    const res = await request.post(path, { headers: json, data: body });
    expect(res.status(), path).toBe(404);
  }
  for (const method of ['PUT', 'DELETE', 'PATCH']) {
    const res = await request.fetch('/api/search', { method, headers: json, data: body });
    expect(res.status(), method).toBe(405);
  }
});

test('GET outside the allowlist: unknown paths 404, out-of-bounds queries 400', async ({
  request,
}) => {
  const uuid = '00000000-0000-4000-8000-000000000000';
  for (const path of [
    '/api/internal/answer',
    '/api/runs/not-a-uuid',
    `/api/runs/${uuid}/results/extra`,
    '/api/questions/%2e%2e%2finternal',
    '/api/ask',
  ]) {
    const res = await request.get(path);
    expect(res.status(), path).toBe(404);
    expect(await res.json(), path).toEqual({ code: 'not_found', message: 'Not found.' });
  }
  for (const path of [
    '/api/runs/latest?subset=prod',
    '/api/runs/compare?ids=a,b',
    `/api/runs/compare?ids=${uuid}`,
    `/api/runs/${uuid}/results?k=21`,
    `/api/runs/${uuid}/results?pageSize=51`,
    `/api/runs/${uuid}/results?k=5&k=6`,
    '/api/runs?debug=1',
  ]) {
    const res = await request.get(path);
    expect(res.status(), path).toBe(400);
    expect(await res.json(), path).toEqual({
      code: 'invalid_request',
      message: 'Request validation failed.',
    });
  }
});

test('text/plain is 415 and a foreign Origin is 403, with fixed bodies', async ({ request }) => {
  const plain = await request.post('/api/search', {
    headers: { 'content-type': 'text/plain' },
    data: body,
  });
  expect(plain.status()).toBe(415);
  expect(await plain.json()).toEqual({
    code: 'unsupported_media_type',
    message: 'Request refused.',
  });

  const evil = await request.post('/api/search', {
    headers: { ...json, origin: 'https://evil.example' },
    data: body,
  });
  expect(evil.status()).toBe(403);
  expect((await evil.json()).code).toBe('cross_site_forbidden');
});

test('a body over 16 KB is 413', async ({ request }) => {
  const res = await request.post('/api/search', {
    headers: json,
    data: JSON.stringify({ question: 'x'.repeat(17 * 1024), config: 'fts' }),
  });
  expect(res.status()).toBe(413);
});

test('api validation errors arrive with the fixed shape and no echo', async ({ request }) => {
  const res = await request.post('/api/search', {
    headers: json,
    data: JSON.stringify({ question: 'MARKER-e2e', config: 'fts', k: 99 }),
  });
  expect(res.status()).toBe(400);
  expect(await res.json()).toEqual({
    code: 'invalid_request',
    message: 'Request validation failed.',
  });
});

test('liveness and readiness through web', async ({ request }) => {
  const live = await request.get('/healthz');
  expect(live.status()).toBe(200);
  expect(await live.json()).toEqual({ status: 'ok' });
  const ready = await request.get('/api/health');
  expect(ready.status()).toBe(200);
  expect((await ready.json()).deps.db).toBe('ok');
  expect(ready.headers()['x-powered-by']).toBeUndefined();
  expect(ready.headers()['x-content-type-options']).toBe('nosniff');
});
