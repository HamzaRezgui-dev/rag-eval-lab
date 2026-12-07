import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { configureApp } from '../../src/configure-app';
import { FETCH, type FetchFn } from '../../src/search/ml.client';
import { GOLD_RANKS, RUN, seedClient, seedRuns, type Seed } from './seed-runs';

// Edge cases of the runs endpoints against the same seeded runs as runs.int-spec (M3 test
// pass): self-comparison, swapped comparison, gold ranks outside k or beyond the retrieval
// depth, nFound and the per-type summary at every cutoff, and the page bounds end to end.
const describeSeeded = process.env.PGHOST && process.env.SEED_PGUSER ? describe : describe.skip;

const mlLive: FetchFn = () => Promise.resolve(new Response('{"status":"ok"}', { status: 200 }));
const UNKNOWN = 'a3a00000-0000-4000-8000-0000000000fe';

interface Row {
  group: string;
  metric: string;
  a: number;
  b: number;
  delta: number;
}
interface Item {
  questionId: string;
  gold: { chunkId: number; rank: number | null }[];
  ranked: { rank: number; isGold: boolean }[];
  nFound: number;
}

let app: NestExpressApplication;
let ip = 0;
const get = (path: string) =>
  request(app.getHttpServer())
    .get(path)
    .set('x-client-ip', `198.51.100.${(++ip % 250) + 1}`);

describeSeeded('runs endpoints: edge cases (real SQL as api_ro)', () => {
  let seed: Seed;
  const keyOf = (qid: string) => seed.questions.find((q) => q.externalId === qid)?.key ?? '?';
  const resultsAt = async (query: string) => {
    const res = await get(`/api/runs/${RUN.fts}/results?pageSize=50&${query}`);
    expect(res.status).toBe(200);
    return res.body as { k: number; items: Item[]; summary: unknown[]; total: number };
  };

  beforeAll(async () => {
    const c = seedClient();
    if (!c) throw new Error('SEED_PGUSER not set');
    await c.connect();
    try {
      seed = await seedRuns(c);
    } finally {
      await c.end();
    }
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
  });

  afterAll(async () => {
    await app.close();
  });

  // --- compare ------------------------------------------------------------------------

  it('compare: the same run twice is a 200 with every delta exactly 0', async () => {
    const res = await get(`/api/runs/compare?ids=${RUN.fts},${RUN.fts}`);
    expect(res.status).toBe(200);
    expect(res.body.a.id).toBe(RUN.fts);
    expect(res.body.b).toEqual(res.body.a);
    expect(res.body.sameCorpus).toBe(true);
    const rows = res.body.rows as Row[];
    expect(rows).toHaveLength(15);
    for (const r of rows) {
      expect(r.a).toBe(r.b);
      expect(r.delta).toBe(0);
    }
  });

  it('compare: swapping a and b negates every delta and keeps the row order', async () => {
    const ab = (await get(`/api/runs/compare?ids=${RUN.fts},${RUN.dense}`)).body.rows as Row[];
    const ba = (await get(`/api/runs/compare?ids=${RUN.dense},${RUN.fts}`)).body.rows as Row[];
    expect(ba.map((r) => [r.group, r.metric])).toEqual(ab.map((r) => [r.group, r.metric]));
    ab.forEach((r, i) => {
      expect(ba[i].a).toBe(r.b);
      expect(ba[i].b).toBe(r.a);
      expect(ba[i].delta).toBeCloseTo(-r.delta, 12);
    });
    // dense is better on every seeded metric, so b - a is positive for (fts, dense)
    expect(ab.filter((r) => r.metric !== 'n').every((r) => r.delta > 0)).toBe(true);
  });

  it('compare: uppercase ids are accepted and answered with lowercase ids', async () => {
    const res = await get(
      `/api/runs/compare?ids=${RUN.fts.toUpperCase()},${RUN.dense.toUpperCase()}`,
    );
    expect(res.status).toBe(200);
    expect([res.body.a.id, res.body.b.id]).toEqual([RUN.fts, RUN.dense]);
  });

  it.each([
    ['an unknown b', `${RUN.fts},${UNKNOWN}`],
    ['an unknown a', `${UNKNOWN},${RUN.fts}`],
    ['a running b', `${RUN.fts},${RUN.running}`],
  ])('compare: %s is a 404', async (_name, ids) => {
    const res = await get(`/api/runs/compare?ids=${ids}`);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ code: 'not_found', message: 'Not found.' });
  });

  it('compare: a retrieval run against a generation run shares only n', async () => {
    const res = await get(`/api/runs/compare?ids=${RUN.fts},${RUN.generation}`);
    expect(res.status).toBe(200);
    expect(res.body.rows).toEqual([{ group: 'overall', metric: 'n', a: 6, b: 6, delta: 0 }]);
  });

  // --- results: gold ranks, nFound, summary -----------------------------------------------

  it('gold outside k keeps its rank and its gold mark in the stored list (k only filters)', async () => {
    const body = await resultsAt('k=10');
    const b4 = body.items.find((i) => keyOf(i.questionId) === 'b4') as Item;
    expect(b4.nFound).toBe(0);
    expect(b4.gold.map((g) => g.rank)).toEqual([12, 15]);
    expect(b4.ranked.filter((r) => r.isGold).map((r) => r.rank)).toEqual([12, 15]);
  });

  it('gold not retrieved within the depth is a null rank, never 0 or 101', async () => {
    const body = await resultsAt('k=20');
    const b3 = body.items.find((i) => keyOf(i.questionId) === 'b3') as Item;
    expect(b3.gold.map((g) => g.rank)).toEqual([null, null]);
    expect(b3.ranked.some((r) => r.isGold)).toBe(false);
    const c2 = body.items.find((i) => keyOf(i.questionId) === 'c2') as Item;
    expect(c2.gold.map((g) => g.rank)).toEqual([null, 8]);
  });

  it.each([1, 2, 5, 10, 15, 20])('nFound at k=%i counts gold ranks <= k', async (k) => {
    const body = await resultsAt(`k=${k}`);
    expect(body.k).toBe(k);
    expect(body.items).toHaveLength(6);
    for (const item of body.items) {
      const ranks = GOLD_RANKS[keyOf(item.questionId)];
      expect(item.nFound).toBe(ranks.filter((r) => r !== null && r <= k).length);
    }
  });

  it.each<[number, object[]]>([
    [
      2,
      [
        { type: 'bridge', n: 4, foundAll: 0, missedOne: 1, missedBoth: 3 },
        { type: 'comparison', n: 2, foundAll: 1, missedOne: 0, missedBoth: 1 },
      ],
    ],
    [
      20,
      [
        { type: 'bridge', n: 4, foundAll: 2, missedOne: 1, missedBoth: 1 },
        { type: 'comparison', n: 2, foundAll: 1, missedOne: 1, missedBoth: 0 },
      ],
    ],
  ])('summary at k=%i, hand-checked from the seed table', async (k, expected) => {
    expect((await resultsAt(`k=${k}`)).summary).toEqual(expected);
  });

  it('the summary ignores the type and missed filters', async () => {
    const all = await resultsAt('k=5');
    const filtered = await resultsAt('k=5&type=comparison&missed=both');
    expect(filtered.summary).toEqual(all.summary);
    expect(filtered.total).toBeLessThan(all.total);
  });

  it('missed=one and missed=both partition the not-found-all questions at every k', async () => {
    for (const k of [1, 2, 5, 10, 20]) {
      const all = await resultsAt(`k=${k}`);
      const one = await resultsAt(`k=${k}&missed=one`);
      const both = await resultsAt(`k=${k}&missed=both`);
      const foundAll = all.items.filter((i) => i.nFound === i.gold.length).length;
      expect(one.total + both.total + foundAll).toBe(all.total);
      const ids = new Set([...one.items, ...both.items].map((i) => i.questionId));
      expect(ids.size).toBe(one.total + both.total);
    }
  });

  // --- page bounds end to end ------------------------------------------------------------

  it.each([
    ['/api/runs?page=500', 200],
    ['/api/runs?page=501', 400],
    ['/api/runs?pageSize=50', 200],
    ['/api/runs?pageSize=51', 400],
    [`/api/runs/${RUN.fts}/results?page=500&pageSize=50`, 200],
    [`/api/runs/${RUN.fts}/results?page=501`, 400],
    [`/api/runs/${RUN.fts}/results?k=0`, 400],
    [`/api/runs/${RUN.fts}/results?k=21`, 400],
    [`/api/runs/${RUN.fts}/results?missed=all`, 400],
  ])('%s -> %i', async (path, status) => {
    const res = await get(path);
    expect(res.status).toBe(status);
    if (status === 200) expect(Array.isArray(res.body.items)).toBe(true);
    else expect(res.body.code).toBe('invalid_request');
  });

  it('the last page of results is empty but keeps the total', async () => {
    const res = await get(`/api/runs/${RUN.fts}/results?page=500&pageSize=50&missed=both`);
    expect(res.body).toMatchObject({ items: [], page: 500, pageSize: 50, total: 2 });
  });
});
