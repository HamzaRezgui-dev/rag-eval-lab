import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { Pool } from 'pg';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { configureApp } from '../../src/configure-app';
import { withDbErrors } from '../../src/db/db-errors';
import { PG_POOL } from '../../src/db/db.module';
import { FETCH, type FetchFn } from '../../src/search/ml.client';
import { GOLD_RANKS, METRICS, RUN, seedClient, seedRuns, type Seed } from './seed-runs';

// The runs endpoints with the real SQL (runs_queries.sql) as api_ro against a migrated
// Postgres with the ci fixture ingested. The seeded part needs a role that can INSERT
// eval rows (SEED_PGUSER=ops, SEED_PGPASSWORD); api_ro itself stays read-only.
const describeDb = process.env.PGHOST ? describe : describe.skip;
const describeSeeded = process.env.PGHOST && process.env.SEED_PGUSER ? describe : describe.skip;
if (process.env.PGHOST && !process.env.SEED_PGUSER) {
  process.stderr.write('runs.int-spec: SEED_PGUSER not set, seeded runs tests are skipped\n');
}

const mlLive: FetchFn = () => Promise.resolve(new Response('{"status":"ok"}', { status: 200 }));
const UNKNOWN = 'a3a00000-0000-4000-8000-0000000000ff';

let app: NestExpressApplication;
let ip = 0;
const get = (path: string) =>
  request(app.getHttpServer())
    .get(path)
    .set('x-client-ip', `192.0.2.${(++ip % 250) + 1}`);

async function startApp(): Promise<void> {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(FETCH)
    .useValue(mlLive)
    .compile();
  app = moduleRef.createNestApplication<NestExpressApplication>({
    bodyParser: false,
    logger: false,
  });
  configureApp(app);
  await app.init();
}

describeDb('runs endpoints: database limits (api_ro)', () => {
  beforeAll(startApp);
  afterAll(async () => {
    await app.close();
  });

  it('the pool runs with the role statement_timeout of 2 s', async () => {
    const pool = app.get<Pool>(PG_POOL);
    const r = await pool.query<{ statement_timeout: string }>('SHOW statement_timeout');
    expect(r.rows[0].statement_timeout).toBe('2s');
  });

  it('a statement past the timeout becomes a 503 db_timeout, not a 500', async () => {
    const pool = app.get<Pool>(PG_POOL);
    await expect(withDbErrors(() => pool.query('SELECT pg_sleep(3)'))).rejects.toMatchObject({
      code: 'db_timeout',
      retryAfterS: 1,
    });
  }, 10_000);

  it('unknown or malformed run ids: 404 / 400, never a 500', async () => {
    expect((await get(`/api/runs/${UNKNOWN}`)).status).toBe(404);
    expect((await get(`/api/runs/${UNKNOWN}/results`)).status).toBe(404);
    expect((await get(`/api/runs/compare?ids=${UNKNOWN},${UNKNOWN}`)).status).toBe(404);
    expect((await get('/api/runs/xyz')).status).toBe(400);
  });

  it('api_ro cannot write eval runs', async () => {
    const pool = app.get<Pool>(PG_POOL);
    await expect(pool.query('DELETE FROM eval_run WHERE id = $1', [UNKNOWN])).rejects.toThrow(
      /permission denied/,
    );
  });
});

describeSeeded('runs endpoints against seeded runs (real SQL as api_ro)', () => {
  let seed: Seed;

  beforeAll(async () => {
    const c = seedClient();
    if (!c) throw new Error('SEED_PGUSER not set');
    await c.connect();
    try {
      seed = await seedRuns(c);
    } finally {
      await c.end();
    }
    await startApp();
  });

  afterAll(async () => {
    await app.close();
  });

  async function allRunIds(query = ''): Promise<string[]> {
    const ids: string[] = [];
    for (let page = 1; page <= 20; page++) {
      const res = await get(`/api/runs?pageSize=50&page=${page}${query}`);
      expect(res.status).toBe(200);
      const items = res.body.items as { id: string }[];
      ids.push(...items.map((i) => i.id));
      if (items.length < 50) {
        expect(ids).toHaveLength(res.body.total);
        break;
      }
    }
    return ids;
  }

  it('lists complete runs only, newest first', async () => {
    const ids = await allRunIds('&subset=ci');
    const seeded = ids.filter((id) => (Object.values(RUN) as string[]).includes(id));
    expect(seeded).toEqual([RUN.otherCorpus, RUN.generation, RUN.dense, RUN.fts, RUN.ftsOlder]);
  });

  it('filters by kind and by subset', async () => {
    const gen = await allRunIds('&kind=generation');
    expect(gen).toContain(RUN.generation);
    expect(gen).not.toContain(RUN.fts);
    const res = await get('/api/runs?kind=retrieval');
    expect((res.body.items as { kind: string }[]).every((i) => i.kind === 'retrieval')).toBe(true);
    expect(await allRunIds('&subset=full')).not.toContain(RUN.fts);
  });

  it('pages are disjoint and agree with the total', async () => {
    const p1 = await get('/api/runs?subset=ci&pageSize=2&page=1');
    const p2 = await get('/api/runs?subset=ci&pageSize=2&page=2');
    expect(p1.body.total).toBeGreaterThanOrEqual(5);
    expect(p1.body).toMatchObject({ page: 1, pageSize: 2 });
    expect(p1.body.items).toHaveLength(2);
    const a = (p1.body.items as { id: string }[]).map((i) => i.id);
    const b = (p2.body.items as { id: string }[]).map((i) => i.id);
    expect(a.filter((id) => b.includes(id))).toEqual([]);
  });

  it('list items have the documented shape and types', async () => {
    const res = await get('/api/runs?subset=ci&pageSize=50');
    const item = (res.body.items as Record<string, unknown>[]).find((i) => i.id === RUN.fts);
    expect(item).toEqual({
      id: RUN.fts,
      kind: 'retrieval',
      configName: 'fts',
      config: { name: 'fts', retriever: 'fts', search_mode: 'fts' },
      configHash: 'hash-fts',
      searchMode: 'fts',
      subset: 'ci',
      corpusSize: 992,
      corpusHash: seed.corpusHash,
      nQuestions: 6,
      liveAvailable: true,
      metrics: METRICS.fts,
      codeVersion: 'test-seed',
      host: { label: 'test' },
      createdAt: '2026-01-02T00:00:00.000Z',
      durationMs: 1234,
    });
  });

  it('latest: newest run per config, retrieval only, offline configs flagged', async () => {
    const res = await get('/api/runs/latest?subset=ci');
    expect(res.status).toBe(200);
    const items = res.body.items as { id: string; liveAvailable: boolean }[];
    const ids = items.map((i) => i.id);
    expect(ids).toEqual(expect.arrayContaining([RUN.fts, RUN.dense, RUN.otherCorpus]));
    expect(ids).not.toContain(RUN.ftsOlder);
    expect(ids).not.toContain(RUN.generation);
    expect(ids).not.toContain(RUN.failed);
    expect(items.find((i) => i.id === RUN.otherCorpus)?.liveAvailable).toBe(false);
  });

  it('detail: every reproducibility field; failed and running runs are 404', async () => {
    const res = await get(`/api/runs/${RUN.dense}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id: RUN.dense,
      configName: 'dense-bge-exact',
      searchMode: 'exact',
      metrics: METRICS.dense,
      modelRevisions: { bge: 'rev-test' },
      embeddingsHashes: {},
      runKey: `key-${RUN.dense}`,
      corpusHash: seed.corpusHash,
    });
    expect((await get(`/api/runs/${RUN.failed}`)).status).toBe(404);
    expect((await get(`/api/runs/${RUN.running}`)).status).toBe(404);
    expect((await get(`/api/runs/${RUN.dense.toUpperCase()}`)).body.id).toBe(RUN.dense);
  });

  it('compare: b - a for every metric of every group', async () => {
    const res = await get(`/api/runs/compare?ids=${RUN.fts},${RUN.dense}`);
    expect(res.status).toBe(200);
    expect(res.body.a.id).toBe(RUN.fts);
    expect(res.body.b.id).toBe(RUN.dense);
    expect(res.body.sameCorpus).toBe(true);
    const rows = res.body.rows as {
      group: string;
      metric: string;
      a: number;
      b: number;
      delta: number;
    }[];
    expect(new Set(rows.map((r) => r.group))).toEqual(new Set(['overall', 'bridge', 'comparison']));
    // latency_ms and depth are not metrics and never appear
    expect(rows.map((r) => r.metric)).not.toContain('latency_ms');
    for (const r of rows) {
      const group = r.group as 'overall' | 'bridge' | 'comparison';
      const a = (METRICS.fts[group] as Record<string, number>)[r.metric];
      const b = (METRICS.dense[group] as Record<string, number>)[r.metric];
      expect(r).toEqual({ group, metric: r.metric, a, b, delta: expect.any(Number) });
      expect(r.delta).toBeCloseTo(b - a, 12);
    }
    expect(rows).toHaveLength(15); // 5 keys (n, mrr, recall@10, both_hit@10, ndcg@10) x 3
  });

  it('compare: runs on different corpora are flagged, missing or failed runs are 404', async () => {
    const res = await get(`/api/runs/compare?ids=${RUN.fts},${RUN.otherCorpus}`);
    expect(res.body.sameCorpus).toBe(false);
    expect((await get(`/api/runs/compare?ids=${RUN.fts},${RUN.failed}`)).status).toBe(404);
  });

  const byKey = () => new Map(seed.questions.map((q) => [q.externalId, q.key]));
  const keysOf = (body: { items: { questionId: string }[] }) =>
    body.items.map((i) => byKey().get(i.questionId));
  /** Results are ordered by question pk; bridge and comparison ids may interleave. */
  const ordered = (keys: string[]) =>
    seed.questions
      .filter((q) => keys.includes(q.key))
      .sort((a, b) => Number(a.pk) - Number(b.pk))
      .map((q) => q.key);

  it('results at the default k 10: all six questions, summary per type, license', async () => {
    const res = await get(`/api/runs/${RUN.fts}/results`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ runId: RUN.fts, k: 10, page: 1, pageSize: 20, total: 6 });
    expect(keysOf(res.body)).toEqual(ordered(['b1', 'b2', 'b3', 'b4', 'c1', 'c2']));
    expect(res.body.summary).toEqual([
      { type: 'bridge', n: 4, foundAll: 1, missedOne: 1, missedBoth: 2 },
      { type: 'comparison', n: 2, foundAll: 1, missedOne: 1, missedBoth: 0 },
    ]);
    expect(res.body.license.spdx).toBe('CC-BY-SA-4.0');
  });

  it('a result row carries gold ranks, titles aligned with ids, and the ranked list', async () => {
    const res = await get(`/api/runs/${RUN.fts}/results?type=bridge&pageSize=1`);
    const item = res.body.items[0] as {
      questionId: string;
      question: string;
      type: string;
      gold: { chunkId: number; title: string; rank: number | null }[];
      ranked: { rank: number; chunkId: number; title: string; isGold: boolean; score: number }[];
      nFound: number;
    };
    const q = seed.questions[0];
    expect(item.questionId).toBe(q.externalId);
    expect(item.question.length).toBeGreaterThan(10);
    expect(item.nFound).toBe(2);
    expect(item.gold).toEqual(
      q.goldChunkIds.map((id, i) => ({
        chunkId: Number(id),
        title: seed.titles.get(id),
        rank: GOLD_RANKS.b1[i],
      })),
    );
    expect(item.ranked).toHaveLength(20);
    expect(item.ranked.map((r) => r.rank)).toEqual([...Array(20).keys()].map((i) => i + 1));
    expect(item.ranked.filter((r) => r.isGold).map((r) => r.rank)).toEqual([1, 3]);
    for (const r of item.ranked) {
      expect(typeof r.chunkId).toBe('number');
      expect(r.title).toBe(seed.titles.get(String(r.chunkId)));
    }
    expect(item.ranked[0].score).toBeCloseTo(1, 6);
  });

  it.each<[string, string[]]>([
    ['missed=both', ['b3', 'b4']],
    ['missed=one', ['b2', 'c2']],
    ['missed=both&k=20', ['b3']],
    ['missed=one&k=20', ['b2', 'c2']],
    ['missed=both&k=2', ['b2', 'b3', 'b4', 'c2']],
    ['missed=one&k=2', ['b1']],
    ['missed=one&k=1', ['b1', 'c1']],
    ['type=comparison', ['c1', 'c2']],
    ['type=bridge&missed=both', ['b3', 'b4']],
  ])('results filter %s', async (query, expected) => {
    const res = await get(`/api/runs/${RUN.fts}/results?${query}`);
    expect(res.status).toBe(200);
    expect(keysOf(res.body)).toEqual(ordered(expected));
    expect(res.body.total).toBe(expected.length);
  });

  it('results pages are stable and disjoint', async () => {
    const p1 = await get(`/api/runs/${RUN.fts}/results?pageSize=4&page=1`);
    const p2 = await get(`/api/runs/${RUN.fts}/results?pageSize=4&page=2`);
    const p3 = await get(`/api/runs/${RUN.fts}/results?pageSize=4&page=3`);
    const all = ordered(['b1', 'b2', 'b3', 'b4', 'c1', 'c2']);
    expect(keysOf(p1.body)).toEqual(all.slice(0, 4));
    expect(keysOf(p2.body)).toEqual(all.slice(4));
    expect(p3.body.items).toEqual([]);
    expect(p3.body.total).toBe(6);
  });

  it('a run without results is an empty page, not a 404', async () => {
    const res = await get(`/api/runs/${RUN.dense}/results`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ items: [], total: 0, summary: [] });
  });

  it('results of a failed run are 404', async () => {
    expect((await get(`/api/runs/${RUN.failed}/results`)).status).toBe(404);
  });
});
