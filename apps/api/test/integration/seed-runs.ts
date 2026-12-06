import { Client } from 'pg';

/**
 * Seeds hand-built eval runs on the ingested ci corpus, as a role with INSERT on
 * eval_run/eval_result (`ops`; api_ro cannot write). Fixed ids and ON CONFLICT DO NOTHING
 * make it idempotent; nothing is deleted (ops has no DELETE, and the database is a
 * throwaway one). Gold ranks are chosen so every failure-explorer case is known:
 *
 *   q   type        gold ranks   k=2         k=10         k=20
 *   b1  bridge      [1, 3]       missed one  found all    found all
 *   b2  bridge      [5, null]    missed both missed one   missed one
 *   b3  bridge      [null, null] missed both missed both  missed both
 *   b4  bridge      [12, 15]     missed both missed both  found all
 *   c1  comparison  [2, 1]       found all   found all    found all
 *   c2  comparison  [null, 8]    missed both missed one   missed one
 */
export const RUN = {
  fts: 'a3a00000-0000-4000-8000-000000000001',
  dense: 'a3a00000-0000-4000-8000-000000000002',
  ftsOlder: 'a3a00000-0000-4000-8000-000000000003', // same config as fts, older: hidden by latest
  failed: 'a3a00000-0000-4000-8000-000000000004',
  running: 'a3a00000-0000-4000-8000-000000000005',
  generation: 'a3a00000-0000-4000-8000-000000000006',
  otherCorpus: 'a3a00000-0000-4000-8000-000000000007', // offline-only, different corpus hash
} as const;

export const GOLD_RANKS: Record<string, (number | null)[]> = {
  b1: [1, 3],
  b2: [5, null],
  b3: [null, null],
  b4: [12, 15],
  c1: [2, 1],
  c2: [null, 8],
};

export const METRICS = {
  fts: {
    overall: { n: 6, mrr: 0.25, 'recall@10': 0.5, 'both_hit@10': 0.25, 'ndcg@10': 0.3 },
    bridge: { n: 4, mrr: 0.2, 'recall@10': 0.375, 'both_hit@10': 0.25, 'ndcg@10': 0.25 },
    comparison: { n: 2, mrr: 0.5, 'recall@10': 0.75, 'both_hit@10': 0.5, 'ndcg@10': 0.5 },
    latency_ms: { p50: 3, p95: 7, mean: 4, host_label: 'test' },
    depth: 100,
  },
  dense: {
    overall: { n: 6, mrr: 0.75, 'recall@10': 0.875, 'both_hit@10': 0.75, 'ndcg@10': 0.8 },
    bridge: { n: 4, mrr: 0.7, 'recall@10': 0.875, 'both_hit@10': 0.75, 'ndcg@10': 0.75 },
    comparison: { n: 2, mrr: 1, 'recall@10': 1, 'both_hit@10': 1, 'ndcg@10': 1 },
    depth: 100,
  },
};

export interface SeededQuestion {
  key: string;
  pk: string;
  externalId: string;
  qtype: string;
  goldChunkIds: string[];
}

export interface Seed {
  corpusId: number;
  corpusHash: string;
  questions: SeededQuestion[];
  /** chunk id -> title, for every chunk used in a ranked list */
  titles: Map<string, string>;
}

export function seedClient(): Client | null {
  const user = process.env.SEED_PGUSER;
  if (!user) return null;
  return new Client({
    user,
    password: process.env.SEED_PGPASSWORD,
    application_name: 'api-int-seed',
  });
}

export async function seedRuns(c: Client): Promise<Seed> {
  const corpus = await c.query<{ id: number; corpus_hash: string }>(
    `SELECT id, corpus_hash FROM corpus WHERE subset = 'ci' AND status = 'ready'
     ORDER BY id DESC LIMIT 1`,
  );
  if (!corpus.rows[0]) throw new Error('ingest the ci fixture first');
  const { id: corpusId, corpus_hash: corpusHash } = corpus.rows[0];

  const pick = async (qtype: string, n: number) =>
    (
      await c.query<{ pk: string; external_id: string; gold: string[] }>(
        `SELECT q.id AS pk, q.external_id,
                array_agg(g.chunk_id ORDER BY g.chunk_id)::text[] AS gold
         FROM question q JOIN question_gold g ON g.question_id = q.id
         WHERE q.corpus_id = $1 AND q.qtype = $2
         GROUP BY q.id HAVING count(*) = 2 ORDER BY q.id LIMIT $3`,
        [corpusId, qtype, n],
      )
    ).rows;
  const bridge = await pick('bridge', 4);
  const comparison = await pick('comparison', 2);
  const questions: SeededQuestion[] = [
    ...bridge.map((r, i) => ({ key: `b${i + 1}`, r, qtype: 'bridge' })),
    ...comparison.map((r, i) => ({ key: `c${i + 1}`, r, qtype: 'comparison' })),
  ].map(({ key, r, qtype }) => ({
    key,
    pk: r.pk,
    externalId: r.external_id,
    qtype,
    goldChunkIds: r.gold,
  }));

  const allGold = new Set(questions.flatMap((q) => q.goldChunkIds));
  const fillers = (
    await c.query<{ id: string }>(
      `SELECT id::text FROM chunk WHERE corpus_id = $1 ORDER BY id LIMIT 60`,
      [corpusId],
    )
  ).rows
    .map((r) => r.id)
    .filter((id) => !allGold.has(id));

  const runSql = `INSERT INTO eval_run (id, created_at, kind, config_name, config, config_hash,
      corpus_id, corpus_hash, corpus_size, subset, n_questions, code_version,
      model_revisions, host, embeddings_hashes, search_mode, run_key, live_available,
      metrics, status, duration_ms)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 992, $9, 6, 'test-seed', $10, $11, $12, $13,
      $14, $15, $16, $17, $18)
    ON CONFLICT (id) DO NOTHING`;
  const run = (
    id: string,
    createdAt: string,
    o: {
      kind?: string;
      name: string;
      mode: string;
      metrics: object;
      status?: string;
      live?: boolean;
      corpusHash?: string;
      subset?: string;
    },
  ) =>
    c.query(runSql, [
      id,
      createdAt,
      o.kind ?? 'retrieval',
      o.name,
      { name: o.name, retriever: o.name.split('-')[0], search_mode: o.mode },
      `hash-${o.name}`,
      corpusId,
      o.corpusHash ?? corpusHash,
      o.subset ?? 'ci',
      { bge: 'rev-test' },
      { label: 'test' },
      {},
      o.mode,
      `key-${id}`,
      o.live ?? true,
      o.metrics,
      o.status ?? 'complete',
      o.status === 'running' ? null : 1234,
    ]);

  await run(RUN.ftsOlder, '2026-01-01T00:00:00Z', {
    name: 'fts',
    mode: 'fts',
    metrics: METRICS.fts,
  });
  await run(RUN.fts, '2026-01-02T00:00:00Z', { name: 'fts', mode: 'fts', metrics: METRICS.fts });
  await run(RUN.dense, '2026-01-03T00:00:00Z', {
    name: 'dense-bge-exact',
    mode: 'exact',
    metrics: METRICS.dense,
  });
  await run(RUN.failed, '2026-01-04T00:00:00Z', {
    name: 'fts',
    mode: 'fts',
    metrics: {},
    status: 'failed',
  });
  await run(RUN.running, '2026-01-05T00:00:00Z', {
    name: 'fts',
    mode: 'fts',
    metrics: {},
    status: 'running',
  });
  await run(RUN.generation, '2026-01-06T00:00:00Z', {
    kind: 'generation',
    name: 'gen-k3',
    mode: 'exact',
    metrics: { overall: { n: 6, em: 0.5 } },
  });
  await run(RUN.otherCorpus, '2026-01-07T00:00:00Z', {
    name: 'hybrid_rerank-n20',
    mode: 'exact',
    metrics: METRICS.dense,
    live: false,
    corpusHash: 'other-corpus-hash',
  });

  const titles = new Map<string, string>();
  let f = 0;
  for (const q of questions) {
    const ranks = GOLD_RANKS[q.key];
    const ranked: string[] = [];
    for (let pos = 1; pos <= 20; pos++) {
      const g = ranks.findIndex((r) => r === pos);
      ranked.push(g >= 0 ? q.goldChunkIds[g] : fillers[f++ % fillers.length]);
    }
    await c.query(
      `INSERT INTO eval_result (run_id, question_id, ranked_chunk_ids, scores, gold_chunk_ids,
         gold_ranks, metrics, timings)
       VALUES ($1, $2, $3::bigint[], $4::real[], $5::bigint[], $6::int[], $7, $8)
       ON CONFLICT (run_id, question_id) DO NOTHING`,
      [
        RUN.fts,
        q.pk,
        ranked,
        ranked.map((_, i) => 1 - i / 20),
        q.goldChunkIds,
        ranks,
        { 'recall@10': ranks.filter((r) => r !== null && r <= 10).length / 2 },
        { retrieval_ms: 2.5 },
      ],
    );
    for (const id of ranked) titles.set(id, '');
  }
  const t = await c.query<{ id: string; title: string }>(
    `SELECT id::text, title FROM chunk WHERE id = ANY($1::bigint[])`,
    [[...titles.keys(), ...allGold]],
  );
  for (const r of t.rows) titles.set(r.id, r.title);
  return { corpusId, corpusHash, questions, titles };
}
