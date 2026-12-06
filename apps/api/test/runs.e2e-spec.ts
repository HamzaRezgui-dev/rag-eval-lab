import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { ApiError } from '../src/common/errors';
import { APP_CONFIG, loadConfig } from '../src/config';
import { configureApp } from '../src/configure-app';
import { PG_POOL } from '../src/db/db.module';
import { RunsRepository } from '../src/runs/runs.repository';
import { FETCH, type FetchFn } from '../src/search/ml.client';

// M3: the /api/runs* routes with the repository faked (its SQL is covered by the
// integration suite), and /api/search with dense and hybrid live (ml faked at fetch).
const A = '0b6f3c4e-1d2a-4f5b-9c8d-7e6f5a4b3c2d';
const B = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const CONTRACT = join(__dirname, '..', '..', 'ml', 'tests', 'contract');
const HYBRID = JSON.parse(
  readFileSync(join(CONTRACT, 'retrieve_response_hybrid.json'), 'utf8'),
) as Record<string, unknown>;

const repoCalls: { method: string; args: unknown[] }[] = [];
let repoFailure: Error | null = null;
const record = <T>(method: string, args: unknown[], value: T): Promise<T> => {
  repoCalls.push({ method, args });
  return repoFailure ? Promise.reject(repoFailure) : Promise.resolve(value);
};
const fakeRuns = {
  list: (f: unknown) => record('list', [f], { items: [], page: 1, pageSize: 20, total: 0 }),
  latest: (subset: unknown) => record('latest', [subset], []),
  byId: (id: string) => record('byId', [id], id === A ? { id: A } : null),
  compare: (a: string, b: string) =>
    record(
      'compare',
      [a, b],
      a === A && b === B ? { a: {}, b: {}, sameCorpus: true, rows: [] } : null,
    ),
  results: (id: string, f: unknown) =>
    record('results', [id, f], id === A ? { runId: A, items: [] } : null),
};

let mlStatus = 200;
let mlBody: unknown = HYBRID;
let mlHeaders: Record<string, string> = {};
const mlRequests: unknown[] = [];
const fakeFetch: FetchFn = (_input, init) => {
  if (init?.body) mlRequests.push(JSON.parse(init.body as string));
  return Promise.resolve(
    new Response(JSON.stringify(mlBody), {
      status: mlStatus,
      headers: { 'content-type': 'application/json', ...mlHeaders },
    }),
  );
};

let app: NestExpressApplication;
let ip = 0;
const get = (path: string) =>
  request(app.getHttpServer()).get(path).set('x-client-ip', `203.0.113.${++ip}`);
const search = (body: object) =>
  request(app.getHttpServer())
    .post('/api/search')
    .set('x-client-ip', `203.0.113.${++ip}`)
    .send(body);

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(APP_CONFIG)
    .useValue({ ...loadConfig({ LIVE_CONFIGS: 'fts,dense,hybrid' }), mlUrl: 'http://ml:8000' })
    .overrideProvider(FETCH)
    .useValue(fakeFetch)
    .overrideProvider(PG_POOL)
    .useValue({ query: () => Promise.resolve({ rows: [] }), end: () => Promise.resolve() })
    .overrideProvider(RunsRepository)
    .useValue(fakeRuns)
    .compile();
  app = moduleRef.createNestApplication<NestExpressApplication>({
    bodyParser: false,
    logger: false,
  });
  configureApp(app);
  await app.init();
});

afterAll(async () => {
  await app.close();
});

beforeEach(() => {
  repoCalls.length = 0;
  repoFailure = null;
  mlStatus = 200;
  mlBody = HYBRID;
  mlHeaders = {};
  mlRequests.length = 0;
});

describe('GET /api/runs*', () => {
  it('lists with defaults (page 1, 20 per page)', async () => {
    const res = await get('/api/runs');
    expect(res.status).toBe(200);
    expect(repoCalls).toEqual([
      { method: 'list', args: [{ kind: undefined, subset: undefined, page: 1, pageSize: 20 }] },
    ]);
  });

  it('passes validated filters through', async () => {
    await get('/api/runs?kind=retrieval&subset=dev2000&page=2&pageSize=50');
    expect(repoCalls[0].args[0]).toEqual({
      kind: 'retrieval',
      subset: 'dev2000',
      page: 2,
      pageSize: 50,
    });
  });

  it('routes /latest and /compare to their handlers, never to /:id', async () => {
    expect((await get('/api/runs/latest?subset=ci')).body).toEqual({ items: [] });
    expect(repoCalls[0]).toEqual({ method: 'latest', args: ['ci'] });
    expect((await get(`/api/runs/compare?ids=${A},${B}`)).status).toBe(200);
    expect(repoCalls[1]).toEqual({ method: 'compare', args: [A, B] });
  });

  it('returns one run, and a fixed 404 for an unknown one', async () => {
    expect((await get(`/api/runs/${A}`)).body).toEqual({ id: A });
    const res = await get(`/api/runs/${B}`);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ code: 'not_found', message: 'Not found.' });
  });

  it('lowercases ids before they reach SQL', async () => {
    await get(`/api/runs/${A.toUpperCase()}`);
    expect(repoCalls[0]).toEqual({ method: 'byId', args: [A] });
  });

  it('results: defaults k 10, page 1, 20 per page; filters pass through', async () => {
    await get(`/api/runs/${A}/results`);
    await get(`/api/runs/${A}/results?type=bridge&missed=both&k=5&page=3&pageSize=10`);
    expect(repoCalls.map((c) => c.args)).toEqual([
      [A, { type: undefined, missed: undefined, k: 10, page: 1, pageSize: 20 }],
      [A, { type: 'bridge', missed: 'both', k: 5, page: 3, pageSize: 10 }],
    ]);
    expect((await get(`/api/runs/${B}/results`)).status).toBe(404);
  });

  it('compare: 404 when a run is missing', async () => {
    expect((await get(`/api/runs/compare?ids=${B},${A}`)).status).toBe(404);
  });

  it.each([
    '/api/runs?pageSize=51',
    '/api/runs?page=0',
    '/api/runs?kind=other',
    '/api/runs?order=created_at',
    '/api/runs/latest?subset=nope',
    '/api/runs/compare',
    `/api/runs/compare?ids=${A}`,
    `/api/runs/compare?ids=${A},${B},${A}`,
    `/api/runs/compare?ids=${A}&ids=${B}`,
    '/api/runs/not-a-uuid',
    "/api/runs/1'%20OR%20'1'='1",
    `/api/runs/${A}/results?k=21`,
    `/api/runs/${A}/results?missed=all`,
    `/api/runs/${A}/results?pageSize=1000`,
    '/api/runs/not-a-uuid/results',
  ])('rejects %s with a fixed 400 before any query', async (path) => {
    const res = await get(path);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ code: 'invalid_request', message: 'Request validation failed.' });
    expect(repoCalls).toHaveLength(0);
  });

  it('a database timeout is a 503 with Retry-After, not a 500', async () => {
    repoFailure = new ApiError(503, 'db_timeout', 'The database took too long to answer.', 1);
    const res = await get('/api/runs');
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('1');
    expect(res.body.code).toBe('db_timeout');
  });

  it('an unexpected repository error is a generic 500 without its text', async () => {
    repoFailure = new Error('relation "eval_run" does not exist MARKER-sql');
    const res = await get(`/api/runs/${A}`);
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ code: 'internal_error', message: 'Internal error.' });
    expect(res.text).not.toContain('MARKER');
  });

  it('runs routes are read-only', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/runs')
      .set('x-client-ip', '203.0.113.250')
      .send({});
    expect(res.status).toBe(404);
  });
});

describe('POST /api/search with dense and hybrid live (M3)', () => {
  it.each(['dense', 'hybrid'])('forwards %s to ml', async (config) => {
    const res = await search({ question: 'Who directed Alien?', config, k: 2 });
    expect(res.status).toBe(200);
    expect(mlRequests).toEqual([{ query: 'Who directed Alien?', config, k: 2 }]);
  });

  it('relays the hybrid stage timings and RRF scores', async () => {
    const res = await search({ question: 'Who directed Alien?', config: 'hybrid', k: 2 });
    expect(res.body.timingsMs).toEqual(HYBRID.timingsMs);
    const results = res.body.results as { score: number }[];
    expect(results.map((r) => r.score)).toEqual([0.032522, 0.016129]);
    expect(res.body.license).toEqual(HYBRID.license);
  });

  it('ml not_ready (model loading) is a 503 busy with Retry-After 5', async () => {
    mlStatus = 503;
    mlBody = { code: 'not_ready', message: 'Retrieval is starting, retry shortly.' };
    mlHeaders = { 'retry-after': '5' };
    const res = await search({ question: 'Who directed Alien?', config: 'dense' });
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
    expect(res.body.code).toBe('busy');
  });

  it('ml config_unavailable (fts-only ml deployment) is a clear 422', async () => {
    mlStatus = 422;
    mlBody = { code: 'config_unavailable', message: 'x' };
    const res = await search({ question: 'Who directed Alien?', config: 'hybrid' });
    expect(res.status).toBe(422);
    expect(res.body).toEqual({
      code: 'config_unavailable',
      message: 'This retrieval config is not served by this deployment.',
    });
  });

  it('offline-only configs stay 422 config_offline_only without calling ml', async () => {
    const res = await search({ question: 'Who directed Alien?', config: 'hybrid_rerank' });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('config_offline_only');
    expect(mlRequests).toHaveLength(0);
  });

  it('never sends candidates: the public request has no such field', async () => {
    const res = await search({ question: 'Who directed Alien?', config: 'hybrid', candidates: 1 });
    expect(res.status).toBe(400);
    expect(mlRequests).toHaveLength(0);
  });
});
