import { readFileSync } from 'node:fs';
import { join } from 'node:path';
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

let mlMode: 'ok' | 'busy' | 'down' | 'garbage' | 'html500' | 'hang' | 'degraded' = 'ok';
const mlCalls: { url: string; body: unknown; headers: Record<string, string> }[] = [];

/** A request that never answers, but honours its abort signal (like real fetch). */
const hang = (signal?: AbortSignal | null): Promise<Response> =>
  new Promise((_resolve, reject) => {
    signal?.addEventListener('abort', () => reject(new Error('aborted')));
  });

const fakeFetch: FetchFn = (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (url.endsWith('/health')) {
    // ml-serve readiness body (M3): {status, modelsLoaded, db, corpus, problems?, configs}
    if (mlMode === 'hang') return hang(init?.signal);
    if (mlMode === 'degraded') {
      const body = { status: 'degraded', modelsLoaded: [], db: true, corpus: 'ci' };
      return Promise.resolve(
        new Response(JSON.stringify({ ...body, problems: ['model_loading'] }), { status: 503 }),
      );
    }
    return Promise.resolve(
      new Response('{"status":"ok","modelsLoaded":["bge-small-en-v1.5"],"db":true}', {
        status: mlMode === 'down' ? 503 : 200,
      }),
    );
  }
  mlCalls.push({
    url,
    body: JSON.parse(init?.body as string),
    headers: init?.headers as Record<string, string>,
  });
  if (mlMode === 'garbage') {
    return Promise.resolve(new Response('{"results": "not-a-list"}', { status: 200 }));
  }
  if (mlMode === 'html500') {
    return Promise.resolve(
      new Response('<pre>Traceback: psycopg ... password=MARKER-ml</pre>', { status: 500 }),
    );
  }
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
let dbHang = false;
const fakePool = {
  query: () =>
    dbHang
      ? new Promise(() => undefined)
      : dbUp
        ? Promise.resolve({ rows: [{ '?column?': 1 }] })
        : Promise.reject(new Error('down')),
  end: () => Promise.resolve(),
  on: () => undefined,
};

const listCalls: ListFilter[] = [];
let repoError: Error | null = null;
const fakeRepo = {
  list: (f: ListFilter) => {
    listCalls.push(f);
    if (repoError) return Promise.reject(repoError);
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
  dbHang = false;
  repoError = null;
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

  it('returns 422 config_unavailable for configs not in LIVE_CONFIGS (default: fts only)', async () => {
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
    const res = await request(app.getHttpServer()).get('/health').set('x-client-ip', freshIp());
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok', deps: { db: 'ok', ml: 'ok', llm: 'not_configured' } });
  });

  it('/health is 503 when db is down, ml down is reported but not fatal', async () => {
    dbUp = false;
    let res = await request(app.getHttpServer()).get('/health').set('x-client-ip', freshIp());
    expect(res.status).toBe(503);
    dbUp = true;
    mlMode = 'down';
    res = await request(app.getHttpServer()).get('/health').set('x-client-ip', freshIp());
    expect(res.status).toBe(200);
    expect(res.body.deps.ml).toBe('down');
  });

  it('/health reports ml as degraded while its model loads, without its internals', async () => {
    mlMode = 'degraded';
    const res = await request(app.getHttpServer()).get('/health').set('x-client-ip', freshIp());
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      status: 'ok',
      deps: { db: 'ok', ml: 'degraded', llm: 'not_configured' },
    });
    expect(res.text).not.toContain('model_loading');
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

// --- Added by the M1 test pass ----------------------------------------------------------

const CONTRACT_REQUEST = JSON.parse(
  readFileSync(
    join(__dirname, '..', '..', 'ml', 'tests', 'contract', 'retrieve_request.json'),
    'utf8',
  ),
) as Record<string, unknown>;

describe('api -> ml request contract', () => {
  it('sends ml exactly the fields of the shared request fixture', async () => {
    await search({
      question: CONTRACT_REQUEST.query,
      config: CONTRACT_REQUEST.config,
      k: CONTRACT_REQUEST.k,
      questionId: CONTRACT_REQUEST.questionId,
    });
    expect(mlCalls[0].body).toEqual(CONTRACT_REQUEST);
  });

  it.each([
    ['constructor', { constructor: { prototype: { admin: true } } }],
    ['__proto__', JSON.parse('{"__proto__": {"admin": true}}') as object],
  ])('never forwards a %s key to ml: the request is rejected (N2)', async (_name, extra) => {
    const res = await search({ question: 'Who directed Alien?', config: 'fts', ...extra });
    expect(res.status).toBe(400);
    expect(mlCalls).toHaveLength(0);
  });

  // class-transformer drops these keys silently; StrictValidationPipe rejects them (N2).
  it.each(['constructor', '__proto__', 'prototype'])(
    'rejects an unknown `%s` field like any other unknown field',
    async (key) => {
      const res = await request(app.getHttpServer())
        .post('/api/search')
        .set('x-client-ip', freshIp())
        .set('content-type', 'application/json')
        .send(`{"question":"Who directed Alien?","config":"fts","${key}":{"a":1}}`);
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ code: 'invalid_request', message: 'Request validation failed.' });
      expect(mlCalls).toHaveLength(0);
    },
  );
});

describe('error-shape stability (EXP-8): fixed {code, message}, no internals', () => {
  const fixed = (body: unknown) => {
    expect(Object.keys(body as object).sort()).toEqual(['code', 'message']);
  };

  it('ml 200 with a malformed body becomes 503 retrieval_unavailable, not 500', async () => {
    mlMode = 'garbage';
    const res = await search({ question: 'Who directed Alien?', config: 'fts' });
    expect(res.status).toBe(503);
    expect(res.body).toEqual({
      code: 'retrieval_unavailable',
      message: 'Retrieval is unavailable, retry shortly.',
    });
  });

  it('an ml 500 with a stack trace is not relayed', async () => {
    mlMode = 'html500';
    const res = await search({ question: 'Who directed Alien?', config: 'fts' });
    expect(res.status).toBe(503);
    expect(res.text).not.toMatch(/Traceback|psycopg|MARKER-ml/);
    fixed(res.body);
  });

  it('an unexpected database error is a generic 500 without the error text', async () => {
    repoError = new Error('relation "question" does not exist; password=MARKER-db');
    const res = await request(app.getHttpServer())
      .get('/api/questions')
      .set('x-client-ip', freshIp());
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ code: 'internal_error', message: 'Internal error.' });
    expect(res.text).not.toMatch(/relation|MARKER-db/);
  });

  it.each([
    ['PUT /api/search', () => request(app.getHttpServer()).put('/api/search').send({})],
    ['GET /api/search', () => request(app.getHttpServer()).get('/api/search')],
    ['GET /api/questions/x/y', () => request(app.getHttpServer()).get('/api/questions/x/y')],
  ])('%s is a fixed 404', async (_name, make) => {
    const res = await make().set('x-client-ip', freshIp());
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ code: 'not_found', message: 'Not found.' });
  });

  it('an unsupported JSON charset is a fixed 415', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/search')
      .set('x-client-ip', freshIp())
      .set('content-type', 'application/json; charset=latin1')
      .send('{"question":"MARKER-latin1","config":"fts"}');
    expect(res.status).toBe(415);
    expect(res.body).toEqual({
      code: 'unsupported_media_type',
      message: 'Content-Type must be application/json.',
    });
  });

  it.each([
    ['a JSON array', '[1,2]'],
    ['JSON null', 'null'],
    ['a JSON string', '"Who directed Alien?"'],
  ])('%s body is a fixed 400 and ml is not called', async (_name, raw) => {
    const res = await request(app.getHttpServer())
      .post('/api/search')
      .set('x-client-ip', freshIp())
      .set('content-type', 'application/json')
      .send(raw);
    expect(res.status).toBe(400);
    fixed(res.body);
    expect(mlCalls).toHaveLength(0);
  });

  it('a non-JSON content type never reaches validation with a parsed body', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/search')
      .set('x-client-ip', freshIp())
      .set('content-type', 'text/plain')
      .send('{"question":"Who directed Alien?","config":"fts"}');
    expect(res.status).toBe(400);
    expect(mlCalls).toHaveLength(0);
  });
});

describe('health vs liveness (system-design 7.2)', () => {
  it('/health answers 503 within its 500 ms budget when the db hangs', async () => {
    dbHang = true;
    const t0 = Date.now();
    const res = await request(app.getHttpServer()).get('/health').set('x-client-ip', freshIp());
    expect(res.status).toBe(503);
    expect(res.body).toEqual({
      status: 'degraded',
      deps: { db: 'down', ml: 'ok', llm: 'not_configured' },
    });
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it('/health reports a hanging ml as down and stays 200', async () => {
    mlMode = 'hang';
    const res = await request(app.getHttpServer()).get('/health').set('x-client-ip', freshIp());
    expect(res.status).toBe(200);
    expect(res.body.deps.ml).toBe('down');
  });

  it('/health/live is 200 with db and ml both down', async () => {
    dbHang = true;
    mlMode = 'hang';
    const res = await request(app.getHttpServer()).get('/health/live');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
  });
});

describe('GET /api/questions bounds', () => {
  const get = (path: string) =>
    request(app.getHttpServer()).get(path).set('x-client-ip', freshIp());

  it('accepts page 500 and rejects 501, 1.5 and -1', async () => {
    expect((await get('/api/questions?page=500')).status).toBe(200);
    for (const p of ['501', '1.5', '-1', '']) {
      expect((await get(`/api/questions?page=${p}`)).status).toBe(400);
    }
  });

  it.each(['5adde3a45542997545bbbdc', '5ADDE3A45542997545BBBDC2', '5adde3a45542997545bbbdc2x'])(
    'rejects question id %s with 400 before touching the repository',
    async (id) => {
      const res = await get(`/api/questions/${id}`);
      expect(res.status).toBe(400);
    },
  );
});

describe('rate-limit windows and buckets, with a controlled clock (DOS-1)', () => {
  // The throttler reads Date.now(). A clock far in the future makes every record left by
  // earlier tests expired, and the tests below control window resets exactly.
  let clock = Date.now() + 365 * 24 * 3600 * 1000;
  let spy: jest.SpyInstance<number, []>;
  beforeAll(() => {
    spy = jest.spyOn(Date, 'now').mockImplementation(() => clock);
  });
  afterAll(() => spy.mockRestore());
  const q = { question: 'Who directed Alien?', config: 'fts' };

  it('blocks the 31st search in a window and lets it through once the window is over', async () => {
    const ip = freshIp();
    for (let i = 0; i < 30; i++) expect((await search(q, ip)).status).toBe(200);
    const blocked = await search(q, ip);
    expect(blocked.status).toBe(429);
    expect(blocked.headers['retry-after']).toBe('60');
    clock += 59_000;
    expect((await search(q, ip)).status).toBe(429);
    clock += 1_001;
    expect((await search(q, ip)).status).toBe(200);
    clock += 120_000;
  });

  it('groups IPv6 clients by /64: a new address in the same /64 is still limited', async () => {
    for (let i = 0; i < 30; i++) {
      expect((await search(q, `2001:db8:aa:1::${(i + 1).toString(16)}`)).status).toBe(200);
    }
    expect((await search(q, '2001:db8:aa:1:ffff:ffff:ffff:fffe')).status).toBe(429);
    expect((await search(q, '2001:db8:aa:2::1')).status).toBe(200);
    clock += 120_000;
  });

  it('applies the strict unknown-client limit (10/min) to GET /api/questions too', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) {
      statuses.push((await request(app.getHttpServer()).get('/api/questions')).status);
    }
    expect(statuses.slice(0, 10)).toEqual(Array(10).fill(200));
    expect(statuses[10]).toBe(429);
    clock += 120_000;
  });

  it('a malformed X-Client-IP lands in the unknown bucket, not a fresh one per value', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) {
      statuses.push((await search(q, `not-an-ip-${i}`)).status);
    }
    expect(statuses[10]).toBe(429);
    clock += 120_000;
  });

  it('never rate-limits /health/live (Docker HEALTHCHECK); /health gets the read limit (S2)', async () => {
    for (let i = 0; i < 40; i++) {
      expect((await request(app.getHttpServer()).get('/health/live')).status).toBe(200);
    }
    const ip = freshIp();
    const ready = () => request(app.getHttpServer()).get('/health').set('x-client-ip', ip);
    for (let i = 0; i < 120; i++) expect((await ready()).status).toBe(200);
    const blocked = await ready();
    expect(blocked.status).toBe(429);
    expect(blocked.body.code).toBe('rate_limited');
    clock += 120_000;
  });

  it('clients without X-Client-IP share ONE bucket across routes (N3)', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) statuses.push((await search(q, null)).status);
    for (let i = 0; i < 3; i++) {
      statuses.push((await request(app.getHttpServer()).get('/api/questions')).status);
    }
    for (let i = 0; i < 3; i++)
      statuses.push((await request(app.getHttpServer()).get('/health')).status);
    expect(statuses).toEqual(Array(10).fill(200));
    // 11th request, on yet another route: still the same exhausted bucket
    expect((await request(app.getHttpServer()).get(`/api/questions/${QID}`)).status).toBe(429);
    expect((await search(q, null)).status).toBe(429);
    // a known client is unaffected
    expect((await search(q)).status).toBe(200);
    clock += 120_000;
  });

  it('rejected requests (400) still count against the limit', async () => {
    const ip = freshIp();
    for (let i = 0; i < 30; i++) expect((await search({ question: 'ab' }, ip)).status).toBe(400);
    expect((await search(q, ip)).status).toBe(429);
    clock += 120_000;
  });
});
