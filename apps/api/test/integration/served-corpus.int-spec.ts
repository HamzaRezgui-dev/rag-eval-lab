import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { Client } from 'pg';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { APP_CONFIG, runtimeConfig } from '../../src/config';
import { configureApp } from '../../src/configure-app';
import { FETCH, type FetchFn } from '../../src/search/ml.client';
import { seedClient } from './seed-runs';

// ADR-036 in the api: with two ready corpora loaded (the ci fixture and a copy of it as
// subset `full`, 30 questions), /api/questions follows SERVE_SUBSET exactly like ml-serve,
// and refuses to guess when it is unset. The copy is made and removed as `ops`
// (SEED_PGUSER), so this suite is skipped without it.
const describeSeeded = process.env.PGHOST && process.env.SEED_PGUSER ? describe : describe.skip;

const KNOWN_QID = '5adde3a45542997545bbbdc2';
const COPY_HASH = 'api-int-served-corpus-copy';
const mlLive: FetchFn = () => Promise.resolve(new Response('{"status":"ok"}', { status: 200 }));

/** Copies the ready ci corpus as `full`: documents, chunks, the first 29 questions plus
 * KNOWN_QID, and their gold links (mapped by chunk uid). Returns both corpus ids. */
async function copyCiAsFull(c: Client): Promise<{ ci: number; full: number }> {
  const ci = (
    await c.query<{ id: number }>(
      `SELECT id FROM corpus WHERE subset = 'ci' AND status = 'ready' ORDER BY id DESC LIMIT 1`,
    )
  ).rows[0]?.id;
  if (!ci) throw new Error('ingest the ci fixture first');
  await c.query('BEGIN');
  try {
    const full = (
      await c.query<{ id: number }>(
        `INSERT INTO corpus (name, adapter, source_url, license_spdx, attribution,
           dataset_revision, subset, n_documents, n_chunks, corpus_hash, status)
         SELECT name, adapter, source_url, license_spdx, attribution, dataset_revision,
           'full', n_documents, n_chunks, $2::text, 'ready'
         FROM corpus WHERE id = $1::int RETURNING id`,
        [ci, COPY_HASH],
      )
    ).rows[0].id;
    await c.query(
      `INSERT INTO document (corpus_id, external_ref, title, url, content_hash, metadata)
       SELECT $2::int, external_ref, title, url, content_hash, metadata
       FROM document WHERE corpus_id = $1::int`,
      [ci, full],
    );
    await c.query(
      `INSERT INTO chunk (corpus_id, document_id, ordinal, title, text, sentences,
         n_tokens_embedder, uid, n_tokens_gen)
       SELECT $2::int, nd.id, ch.ordinal, ch.title, ch.text, ch.sentences,
         ch.n_tokens_embedder, ch.uid, ch.n_tokens_gen
       FROM chunk ch
       JOIN document od ON od.id = ch.document_id
       JOIN document nd ON nd.corpus_id = $2::int AND nd.external_ref = od.external_ref
       WHERE ch.corpus_id = $1::int`,
      [ci, full],
    );
    await c.query(
      `INSERT INTO question (corpus_id, external_id, text, answer, qtype, level, subsets)
       SELECT $2::int, external_id, text, answer, qtype, level, ARRAY['full']
       FROM question
       WHERE corpus_id = $1::int
         AND (external_id = $3::text OR id IN (
           SELECT id FROM question WHERE corpus_id = $1::int AND external_id <> $3::text
           ORDER BY id LIMIT 29))`,
      [ci, full, KNOWN_QID],
    );
    await c.query(
      `INSERT INTO question_gold (question_id, chunk_id, supporting_sent_ids)
       SELECT nq.id, nc.id, g.supporting_sent_ids
       FROM question_gold g
       JOIN question oq ON oq.id = g.question_id AND oq.corpus_id = $1::int
       JOIN question nq ON nq.corpus_id = $2::int AND nq.external_id = oq.external_id
       JOIN chunk oc ON oc.id = g.chunk_id
       JOIN chunk nc ON nc.corpus_id = $2::int AND nc.uid = oc.uid`,
      [ci, full],
    );
    await c.query('COMMIT');
    return { ci, full };
  } catch (err) {
    await c.query('ROLLBACK');
    throw err;
  }
}

describeSeeded('served corpus with two ready corpora (ADR-036)', () => {
  let ops: Client;
  let ids: { ci: number; full: number };
  const apps: NestExpressApplication[] = [];
  let ip = 0;

  async function appWith(serveSubset: string | null): Promise<NestExpressApplication> {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(APP_CONFIG)
      .useValue({ ...runtimeConfig, serveSubset })
      .overrideProvider(FETCH)
      .useValue(mlLive)
      .compile();
    const app = moduleRef.createNestApplication<NestExpressApplication>({
      bodyParser: false,
      logger: false,
    });
    configureApp(app);
    await app.init();
    apps.push(app);
    return app;
  }
  const get = (app: NestExpressApplication, path: string) =>
    request(app.getHttpServer())
      .get(path)
      .set('x-client-ip', `198.18.0.${(++ip % 250) + 1}`);

  /** chunk id -> corpus id, read as ops */
  async function corpusOfChunks(chunkIds: number[]): Promise<Set<number>> {
    const r = await ops.query<{ corpus_id: number }>(
      'SELECT DISTINCT corpus_id FROM chunk WHERE id = ANY($1::bigint[])',
      [chunkIds],
    );
    return new Set(r.rows.map((x) => x.corpus_id));
  }

  beforeAll(async () => {
    const c = seedClient();
    if (!c) throw new Error('SEED_PGUSER not set');
    ops = c;
    await ops.connect();
    // A leftover copy from an interrupted run would make the insert collide.
    await ops.query('DELETE FROM corpus WHERE corpus_hash = $1::text', [COPY_HASH]);
    ids = await copyCiAsFull(ops);
  });

  // Each app has its own pool (max 4) and api_ro has CONNECTION LIMIT 6: close them
  // after every test, or the third app gets "too many connections" (53300) as a 503.
  afterEach(async () => {
    while (apps.length) await apps.pop()!.close();
  });

  afterAll(async () => {
    try {
      // Cascades to the copy's documents, chunks, questions and gold links.
      await ops.query('DELETE FROM corpus WHERE corpus_hash = $1::text', [COPY_HASH]);
    } finally {
      await ops.end();
    }
  });

  // Answers per ml's `answers` table (apps/ml/tests/contract/served_corpus_cases.json;
  // the unit tests read it, this suite only sees apps/api in CI): ambiguous is permanent
  // (422 config_unavailable, no Retry-After), none is transient (503 + Retry-After 5).
  it('SERVE_SUBSET unset with two ready corpora: 422 config_unavailable, no guess, no retry', async () => {
    const app = await appWith(null);
    for (const path of ['/api/questions', `/api/questions/${KNOWN_QID}`]) {
      const res = await get(app, path);
      expect(res.status).toBe(422);
      expect(res.headers['retry-after']).toBeUndefined();
      expect(res.body).toEqual({
        code: 'config_unavailable',
        message: 'No corpus is configured to be served on this deployment.',
      });
    }
  });

  it('SERVE_SUBSET=ci lists the ci corpus and its gold chunks', async () => {
    const app = await appWith('ci');
    expect((await get(app, '/api/questions')).body.total).toBe(100);
    const detail = await get(app, `/api/questions/${KNOWN_QID}`);
    expect(detail.status).toBe(200);
    const chunkIds = (detail.body.gold as { chunkId: number }[]).map((g) => g.chunkId);
    expect(chunkIds).toHaveLength(2);
    expect(await corpusOfChunks(chunkIds)).toEqual(new Set([ids.ci]));
  });

  it('SERVE_SUBSET=full lists the other corpus and its own gold chunks', async () => {
    const app = await appWith('full');
    const list = await get(app, '/api/questions');
    expect(list.body.total).toBe(30);
    const random = await get(app, '/api/questions?random=true');
    expect(random.body.total).toBe(30);
    const detail = await get(app, `/api/questions/${KNOWN_QID}`);
    expect(detail.status).toBe(200);
    expect((detail.body.gold as { title: string }[]).map((g) => g.title).sort()).toEqual([
      'Delmer Daves',
      'Jean-Pierre Jeunet',
    ]);
    const chunkIds = (detail.body.gold as { chunkId: number }[]).map((g) => g.chunkId);
    expect(await corpusOfChunks(chunkIds)).toEqual(new Set([ids.full]));
  });

  it('a question only in the unserved corpus is 404, not served from the other one', async () => {
    const onlyCi = (
      await ops.query<{ external_id: string }>(
        `SELECT external_id FROM question WHERE corpus_id = $1::int
         EXCEPT SELECT external_id FROM question WHERE corpus_id = $2::int LIMIT 1`,
        [ids.ci, ids.full],
      )
    ).rows[0].external_id;
    const full = await appWith('full');
    expect((await get(full, `/api/questions/${onlyCi}`)).status).toBe(404);
    const ci = await appWith('ci');
    expect((await get(ci, `/api/questions/${onlyCi}`)).status).toBe(200);
  });

  it('SERVE_SUBSET of a subset with no corpus is a retryable 503 corpus_unavailable', async () => {
    const app = await appWith('dev2000');
    const res = await get(app, '/api/questions');
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
    expect(res.body.code).toBe('corpus_unavailable');
  });

  it('a loading corpus is never served: unset then means the one ready corpus', async () => {
    await ops.query(`UPDATE corpus SET status = 'loading' WHERE id = $1::int`, [ids.full]);
    try {
      const unset = await appWith(null);
      expect((await get(unset, '/api/questions')).body.total).toBe(100);
      const full = await appWith('full');
      expect((await get(full, '/api/questions')).status).toBe(503);
    } finally {
      await ops.query(`UPDATE corpus SET status = 'ready' WHERE id = $1::int`, [ids.full]);
    }
  });

  it('picks up a change per request, without a restart', async () => {
    const app = await appWith(null);
    expect((await get(app, '/api/questions')).status).toBe(422);
    await ops.query(`UPDATE corpus SET status = 'loading' WHERE id = $1::int`, [ids.full]);
    try {
      expect((await get(app, '/api/questions')).status).toBe(200);
    } finally {
      await ops.query(`UPDATE corpus SET status = 'ready' WHERE id = $1::int`, [ids.full]);
    }
  });
});
