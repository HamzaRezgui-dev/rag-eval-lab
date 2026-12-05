import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { Pool } from 'pg';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { configureApp } from '../../src/configure-app';
import { PG_POOL } from '../../src/db/db.module';
import { QuestionsRepository } from '../../src/questions/questions.repository';
import { FETCH, type FetchFn } from '../../src/search/ml.client';

// The real app and repository against Postgres (only ml is faked: it has no role here).
// Needs the ci fixture ingested (apps/ml ingest, or the ml integration suite).
const describeDb = process.env.PGHOST ? describe : describe.skip;

const KNOWN_QID = '5adde3a45542997545bbbdc2';
const mlLive: FetchFn = () => Promise.resolve(new Response('{"status":"ok"}', { status: 200 }));

describeDb('api against real Postgres (api_ro)', () => {
  let app: NestExpressApplication;
  let repo: QuestionsRepository;
  let ip = 0;
  const get = (path: string) =>
    request(app.getHttpServer()).get(path).set('x-client-ip', `198.51.100.${++ip}`);

  beforeAll(async () => {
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
    repo = app.get(QuestionsRepository);
  });

  afterAll(async () => {
    await app.close();
  });

  it('/health is 200 with the db reachable', async () => {
    const res = await get('/health');
    expect(res.status).toBe(200);
    expect(res.body.deps.db).toBe('ok');
  });

  it('lists the ci subset: 100 questions, 20 per page, typed rows', async () => {
    const res = await get('/api/questions');
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(100);
    expect(res.body.page).toBe(1);
    expect(res.body.items).toHaveLength(20);
    for (const item of res.body.items) {
      expect(Object.keys(item).sort()).toEqual(['id', 'text', 'type']);
      expect(item.id).toMatch(/^[0-9a-f]{24}$/);
      expect(['bridge', 'comparison']).toContain(item.type);
    }
  });

  it('pages are stable and disjoint, and cover every question exactly once', async () => {
    const ids: string[] = [];
    for (let page = 1; page <= 6; page++) {
      const p = await repo.list({ random: false, page });
      ids.push(...p.items.map((i) => i.id));
      if (page === 6) expect(p.items).toEqual([]);
    }
    expect(ids).toHaveLength(100);
    expect(new Set(ids).size).toBe(100);
    const again = await repo.list({ random: false, page: 1 });
    expect(again.items.map((i) => i.id)).toEqual(ids.slice(0, 20));
  });

  it.each<[{ type?: string; subset?: string }, number]>([
    [{ type: 'bridge' }, 80],
    [{ type: 'comparison' }, 20],
    [{ subset: 'ci' }, 100],
    [{ subset: 'dev2000' }, 0],
    [{ type: 'comparison', subset: 'ci' }, 20],
  ])('filters %j -> total %d', async (filter, total) => {
    const p = await repo.list({ ...filter, random: false, page: 1 });
    expect(p.total).toBe(total);
    expect(p.items).toHaveLength(Math.min(total, 20));
    if (filter.type) expect(p.items.every((i) => i.type === filter.type)).toBe(true);
  });

  it('random=true returns one question of the requested type, page 1', async () => {
    for (let i = 0; i < 5; i++) {
      const res = await get('/api/questions?random=true&type=comparison&page=3');
      expect(res.status).toBe(200);
      expect(res.body.items).toHaveLength(1);
      expect(res.body.items[0].type).toBe('comparison');
      expect(res.body.page).toBe(1);
      expect(res.body.total).toBe(20);
    }
  });

  it('returns a question with its two gold paragraphs, numeric ids and sorted sentence ids', async () => {
    const res = await get(`/api/questions/${KNOWN_QID}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: KNOWN_QID, type: 'comparison', answer: 'yes' });
    const gold = res.body.gold as { title: string }[];
    expect(gold.map((g) => g.title).sort()).toEqual(['Delmer Daves', 'Jean-Pierre Jeunet']);
    for (const g of res.body.gold as { chunkId: unknown; sentIds: number[] }[]) {
      expect(typeof g.chunkId).toBe('number');
      expect(g.sentIds).toEqual([...g.sentIds].sort((a, b) => a - b));
    }
  });

  it('404 for a well-formed id that does not exist', async () => {
    const res = await get(`/api/questions/${'f'.repeat(24)}`);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ code: 'not_found', message: 'Not found.' });
  });

  it('runs as a read-only role', async () => {
    const pool = app.get<Pool>(PG_POOL);
    await expect(pool.query("DELETE FROM question WHERE external_id = 'x'")).rejects.toThrow(
      /permission denied/,
    );
  });
});
