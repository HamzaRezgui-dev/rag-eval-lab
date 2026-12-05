import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/configure-app';
import { PG_POOL } from '../src/db/db.module';
import { QuestionsRepository, type ListFilter } from '../src/questions/questions.repository';
import { FETCH, type FetchFn } from '../src/search/ml.client';

// ml-serve is mocked at the HTTP boundary (the fetch function), the database at the
// pool / repository boundary. Everything in between is the real application.
const QID = '5adde3a45542997545bbbdc2';

const mlBody = {
  config: 'fts',
  k: 2,
  results: [
    {
      chunkId: 11,
      rank: 1,
      score: 1.1,
      title: 'Jean-Pierre Jeunet',
      text: 'Jean-Pierre Jeunet is a French film director.',
      sentences: ['Jean-Pierre Jeunet is a French film director.'],
      gold: { isGold: true, sentIds: [0] },
    },
  ],
  timingsMs: { fts: 3.2, total: 4.1 },
  license: { spdx: 'CC-BY-SA-4.0', attribution: 'HotpotQA ...' },
};

let mlMode: 'ok' | 'busy' | 'down' = 'ok';
const mlCalls: { url: string; body: unknown; headers: Record<string, string> }[] = [];

const fakeFetch: FetchFn = (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (url.endsWith('/health/live')) {
    return Promise.resolve(
      new Response('{"status":"ok"}', { status: mlMode === 'down' ? 503 : 200 }),
    );
  }
  mlCalls.push({
    url,
    body: JSON.parse(init?.body as string),
    headers: init?.headers as Record<string, string>,
  });
  if (mlMode === 'busy') {
    return Promise.resolve(
      new Response('{"code":"busy"}', { status: 503, headers: { 'retry-after': '2' } }),
    );
  }
  if (mlMode === 'down') {
    return Promise.reject(
      Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }),
    );
  }
  return Promise.resolve(
    new Response(JSON.stringify(mlBody), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  );
};

let dbUp = true;
const fakePool = {
  query: () =>
    dbUp ? Promise.resolve({ rows: [{ '?column?': 1 }] }) : Promise.reject(new Error('down')),
  end: () => Promise.resolve(),
  on: () => undefined,
};

const listCalls: ListFilter[] = [];
const fakeRepo = {
  list: (f: ListFilter) => {
    listCalls.push(f);
    return Promise.resolve({
      items: [{ id: QID, text: 'Are both ...?', type: 'comparison' }],
      page: f.page,
      total: 1,
    });
  },
  byId: (id: string) =>
    Promise.resolve(
      id === QID
        ? {
            id,
            text: 'Are both ...?',
            type: 'comparison',
            answer: 'yes',
            gold: [{ chunkId: 11, title: 'Jean-Pierre Jeunet', sentIds: [0] }],
          }
        : null,
    ),
};

let app: NestExpressApplication;
let ipCounter = 0;
/** A fresh client IP per test, so rate-limit state does not leak between tests. */
const freshIp = () => `198.51.100.${++ipCounter}`;

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(FETCH)
    .useValue(fakeFetch)
    .overrideProvider(PG_POOL)
    .useValue(fakePool)
    .overrideProvider(QuestionsRepository)
    .useValue(fakeRepo)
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
  mlMode = 'ok';
  dbUp = true;
  mlCalls.length = 0;
  listCalls.length = 0;
});

const search = (body: unknown, ip: string | null = freshIp()) => {
  const r = request(app.getHttpServer())
    .post('/api/search')
    .set('content-type', 'application/json');
  if (ip) r.set('x-client-ip', ip);
  return r.send(body as object);
};

describe('POST /api/search', () => {
  it('returns ranked results with gold flags and forwards a normalized query', async () => {
    const res = await search({
      question: '  Who\u0000 directed  Alien? ',
      config: 'fts',
      k: 2,
      questionId: QID,
    });
    expect(res.status).toBe(200);
    expect(res.body.results[0]).toMatchObject({
      chunkId: 11,
      gold: { isGold: true, sentIds: [0] },
    });
    expect(res.body.license.spdx).toBe('CC-BY-SA-4.0');
    expect(mlCalls[0].body).toEqual({
      query: 'Who directed Alien?',
      config: 'fts',
      k: 2,
      questionId: QID,
    });
    expect(mlCalls[0].headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('defaults k to 10', async () => {
    await search({ question: 'Who directed Alien?', config: 'fts' });
    expect((mlCalls[0].body as { k: number }).k).toBe(10);
  });

  it('propagates a well-formed request id from web', async () => {
    await search({ question: 'Who directed Alien?', config: 'fts' }).set('x-request-id', 'abc-123');
    expect(mlCalls[0].headers['x-request-id']).toBe('abc-123');
  });

  it.each([
    [{ question: 'ab', config: 'fts' }],
    [{ question: 'Who directed Alien?', config: 'fts', k: 21 }],
    [{ question: 'Who directed Alien?', config: 'bm25' }],
    [{ question: 'Who directed Alien?', config: 'fts', admin: true }],
    [{ question: 'Who directed Alien?', config: 'fts', questionId: '../../internal/answer' }],
  ])('rejects invalid input %j with a fixed 400 body', async (body) => {
    const res = await search(body);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ code: 'invalid_request', message: 'Request validation failed.' });
    expect(mlCalls).toHaveLength(0);
  });

  it('never echoes input in errors', async () => {
    const res = await search({ question: 'MARKER-9f3', config: 'fts', k: 99, x: 'MARKER-9f3' });
    expect(res.status).toBe(400);
    expect(res.text).not.toContain('MARKER-9f3');
  });

  it('returns 422 config_offline_only for offline configs, without calling ml', async () => {
    for (const config of ['hybrid_rerank', 'dense:granite']) {
      const res = await search({ question: 'Who directed Alien?', config });
      expect(res.status).toBe(422);
      expect(res.body.code).toBe('config_offline_only');
    }
    expect(mlCalls).toHaveLength(0);
  });

  it('returns 422 config_unavailable for configs not live yet (M1: dense, hybrid)', async () => {
    const res = await search({ question: 'Who directed Alien?', config: 'dense' });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('config_unavailable');
  });

  it('returns 413 for bodies over 16 KB', async () => {
    const res = await search({ question: 'x'.repeat(17 * 1024), config: 'fts' });
    expect(res.status).toBe(413);
    expect(res.body).toEqual({ code: 'payload_too_large', message: 'Request body too large.' });
  });

  it('returns 400 for malformed JSON without echoing it', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/search')
      .set('content-type', 'application/json')
      .set('x-client-ip', freshIp())
      .send('{"question": "MARKER-bad-json');
    expect(res.status).toBe(400);
    expect(res.text).not.toContain('MARKER');
  });

  it('maps ml busy to 503 with Retry-After', async () => {
    mlMode = 'busy';
    const res = await search({ question: 'Who directed Alien?', config: 'fts' });
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('2');
    expect(res.body.code).toBe('busy');
  });

  it('maps ml down to 503 retrieval_unavailable', async () => {
    mlMode = 'down';
    const res = await search({ question: 'Who directed Alien?', config: 'fts' });
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('retrieval_unavailable');
    expect(res.headers['retry-after']).toBe('5');
  });
});

describe('rate limiting keyed on X-Client-IP (DOS-1)', () => {
  it('limits search to 30/min per client and answers 429 with Retry-After', async () => {
    const ip = freshIp();
    for (let i = 0; i < 30; i++) {
      expect((await search({ question: 'Who directed Alien?', config: 'fts' }, ip)).status).toBe(
        200,
      );
    }
    const res = await search({ question: 'Who directed Alien?', config: 'fts' }, ip);
    expect(res.status).toBe(429);
    expect(res.body.code).toBe('rate_limited');
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
    // another client is unaffected
    expect((await search({ question: 'Who directed Alien?', config: 'fts' })).status).toBe(200);
  });

  it('ignores forged X-Forwarded-For: same X-Client-IP shares one bucket', async () => {
    const ip = freshIp();
    for (let i = 0; i < 30; i++) {
      const r = await search({ question: 'Who directed Alien?', config: 'fts' }, ip).set(
        'x-forwarded-for',
        `203.0.113.${i}, 10.0.0.${i}`,
      );
      expect(r.status).toBe(200);
    }
    const res = await search({ question: 'Who directed Alien?', config: 'fts' }, ip).set(
      'x-forwarded-for',
      '203.0.113.200',
    );
    expect(res.status).toBe(429);
  });

  it('puts requests without X-Client-IP in one strict shared bucket (10/min)', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) {
      const r = await search({ question: 'Who directed Alien?', config: 'fts' }, null).set(
        'x-forwarded-for',
        `203.0.113.${i}`,
      );
      statuses.push(r.status);
    }
    expect(statuses.slice(0, 10).every((s) => s === 200)).toBe(true);
    expect(statuses[10]).toBe(429);
  });
});

describe('GET /api/questions', () => {
  const get = (path: string) =>
    request(app.getHttpServer()).get(path).set('x-client-ip', freshIp());

  it('lists with filters', async () => {
    const res = await get('/api/questions?type=comparison&subset=ci&page=2');
    expect(res.status).toBe(200);
    expect(res.body.items[0]).toEqual({ id: QID, text: 'Are both ...?', type: 'comparison' });
    expect(listCalls[0]).toEqual({ type: 'comparison', subset: 'ci', random: false, page: 2 });
  });

  it('supports random=true', async () => {
    await get('/api/questions?random=true&type=bridge');
    expect(listCalls[0]).toMatchObject({ random: true, type: 'bridge' });
  });

  it.each([
    '/api/questions?type=other',
    '/api/questions?page=0',
    '/api/questions?page=abc',
    '/api/questions?subset=x',
    '/api/questions?q=free%20text',
    '/api/questions?random=yes',
  ])('rejects %s with 400', async (path) => {
    const res = await get(path);
    expect(res.status).toBe(400);
    expect(listCalls).toHaveLength(0);
  });

  it('returns one question with its gold paragraphs', async () => {
    const res = await get(`/api/questions/${QID}`);
    expect(res.status).toBe(200);
    expect(res.body.gold).toEqual([{ chunkId: 11, title: 'Jean-Pierre Jeunet', sentIds: [0] }]);
  });

  it('404 for an unknown id, 400 for a malformed one', async () => {
    expect((await get('/api/questions/aaaaaaaaaaaaaaaaaaaaaaaa')).status).toBe(404);
    expect((await get('/api/questions/1%27%20OR%201=1')).status).toBe(400);
  });
});

describe('health and unknown routes', () => {
  it('/health is 200 with deps when db is up', async () => {
    const res = await request(app.getHttpServer()).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok', deps: { db: 'ok', ml: 'ok', llm: 'not_configured' } });
  });

  it('/health is 503 when db is down, ml down is reported but not fatal', async () => {
    dbUp = false;
    let res = await request(app.getHttpServer()).get('/health');
    expect(res.status).toBe(503);
    dbUp = true;
    mlMode = 'down';
    res = await request(app.getHttpServer()).get('/health');
    expect(res.status).toBe(200);
    expect(res.body.deps.ml).toBe('down');
  });

  it('/health/live has no dependencies', async () => {
    dbUp = false;
    expect((await request(app.getHttpServer()).get('/health/live')).status).toBe(200);
  });

  it('unknown routes get a fixed 404 body and no x-powered-by', async () => {
    const res = await request(app.getHttpServer()).post('/internal/answer').send({});
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ code: 'not_found', message: 'Not found.' });
    expect(res.headers['x-powered-by']).toBeUndefined();
  });
});
