import type { Pool } from 'pg';
import { ApiError } from '../common/errors';
import { HOTPOTQA_LICENSE } from '../common/license';
import { loadRunsQueries } from './named-queries';
import {
  RunsRepository,
  toResultItem,
  toRunDetail,
  toRunListItem,
  type ResultRow,
  type RunRow,
} from './runs.repository';

const Q = loadRunsQueries();
const RUN_ID = '11111111-2222-4333-8444-555555555555';

const runRow: RunRow = {
  id: RUN_ID,
  kind: 'retrieval',
  config_name: 'dense-bge-hnsw',
  config: { name: 'dense-bge-hnsw', retriever: 'dense', ef_search: 200 },
  config_hash: 'c'.repeat(64),
  search_mode: 'hnsw',
  subset: 'dev2000',
  corpus_size: 19_000,
  corpus_hash: 'h'.repeat(64),
  n_questions: 2000,
  live_available: true,
  metrics: { overall: { n: 2000, mrr: 0.92 } },
  code_version: 'a0ff69f',
  host: { label: 'dev machine' },
  created_at: new Date('2026-12-06T10:00:00Z'),
  duration_ms: '123456',
  model_revisions: { bge: 'rev' },
  embeddings_hashes: { bge: 'e' },
  run_key: 'k'.repeat(64),
};

const resultRow: ResultRow = {
  question_id: '5adde3a45542997545bbbdc2',
  question: 'Are both ... directors?',
  qtype: 'comparison',
  answer: 'yes',
  gold_chunk_ids: ['7', '11'],
  gold_ranks: [2, null],
  gold_titles: ['Delmer Daves', 'Jean-Pierre Jeunet'],
  ranked_chunk_ids: ['3', '7'],
  scores: [0.9, 0.5],
  ranked_titles: ['Other', 'Delmer Daves'],
  metrics: { 'recall@2': 0.5 },
  timings: { retrieval_ms: 3.1 },
  n_found: 1,
};

describe('row mappers', () => {
  it('maps a run row to camelCase, bigint strings to numbers, dates to ISO', () => {
    expect(toRunDetail(runRow)).toEqual({
      id: RUN_ID,
      kind: 'retrieval',
      configName: 'dense-bge-hnsw',
      config: runRow.config,
      configHash: runRow.config_hash,
      searchMode: 'hnsw',
      subset: 'dev2000',
      corpusSize: 19_000,
      corpusHash: runRow.corpus_hash,
      nQuestions: 2000,
      liveAvailable: true,
      metrics: runRow.metrics,
      codeVersion: 'a0ff69f',
      host: { label: 'dev machine' },
      createdAt: '2026-12-06T10:00:00.000Z',
      durationMs: 123456,
      modelRevisions: { bge: 'rev' },
      embeddingsHashes: { bge: 'e' },
      runKey: runRow.run_key,
    });
  });

  it('keeps a missing duration as null, not 0', () => {
    expect(toRunListItem({ ...runRow, duration_ms: null }).durationMs).toBeNull();
  });

  it('zips gold and ranked lists into objects with ranks, titles and gold marks', () => {
    expect(toResultItem(resultRow)).toEqual({
      questionId: resultRow.question_id,
      question: resultRow.question,
      type: 'comparison',
      answer: 'yes',
      gold: [
        { chunkId: 7, title: 'Delmer Daves', rank: 2 },
        { chunkId: 11, title: 'Jean-Pierre Jeunet', rank: null },
      ],
      ranked: [
        { rank: 1, chunkId: 3, score: 0.9, title: 'Other', isGold: false },
        { rank: 2, chunkId: 7, score: 0.5, title: 'Delmer Daves', isGold: true },
      ],
      nFound: 1,
      metrics: { 'recall@2': 0.5 },
      timings: { retrieval_ms: 3.1 },
    });
  });

  it('never shifts titles onto the wrong ids when the title join lost a row', () => {
    const item = toResultItem({ ...resultRow, ranked_titles: ['Delmer Daves'], gold_titles: null });
    expect(item.ranked.map((r) => r.title)).toEqual([null, null]);
    expect(item.gold.map((g) => g.title)).toEqual([null, null]);
  });

  it('handles an empty ranked list (array_agg of nothing is NULL)', () => {
    const item = toResultItem({
      ...resultRow,
      ranked_chunk_ids: [],
      scores: [],
      ranked_titles: null,
    });
    expect(item.ranked).toEqual([]);
  });
});

interface Call {
  sql: string;
  params: unknown[];
}

function fakePool(answer: (sql: string, params: unknown[]) => unknown[] | Error) {
  const calls: Call[] = [];
  let active = 0;
  let maxActive = 0;
  const pool = {
    query: async (sql: string, params: unknown[]) => {
      calls.push({ sql, params });
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setImmediate(r));
      active -= 1;
      const rows = answer(sql, params);
      if (rows instanceof Error) throw rows;
      return { rows };
    },
  };
  return { repo: new RunsRepository(pool as unknown as Pool), calls, maxActive: () => maxActive };
}

describe('RunsRepository', () => {
  it('list: kind/subset as nullable params, page -> offset, total from count_runs', async () => {
    const { repo, calls } = fakePool((sql) =>
      sql === Q.count_runs ? [{ total: 41 }] : [runRow, runRow],
    );
    const page = await repo.list({ kind: 'retrieval', page: 3, pageSize: 20 });
    expect(calls).toEqual([
      { sql: Q.list_runs, params: ['retrieval', null, 20, 40] },
      { sql: Q.count_runs, params: ['retrieval', null] },
    ]);
    expect(page).toMatchObject({ page: 3, pageSize: 20, total: 41 });
    expect(page.items).toHaveLength(2);
  });

  it('results: null without further queries when the run does not exist', async () => {
    const { repo, calls } = fakePool(() => []);
    const out = await repo.results(RUN_ID, { k: 10, page: 1, pageSize: 20 });
    expect(out).toBeNull();
    expect(calls.map((c) => c.sql)).toEqual([Q.get_run]);
  });

  it('results: filters and cutoff in the documented parameter order, one query at a time', async () => {
    const { repo, calls, maxActive } = fakePool((sql) => {
      if (sql === Q.get_run) return [runRow];
      if (sql === Q.count_run_results) return [{ total: 7 }];
      if (sql === Q.missed_summary) {
        return [{ qtype: 'bridge', n: 80, found_all: 50, missed_one: 20, missed_both: 10 }];
      }
      return [resultRow];
    });
    const out = await repo.results(RUN_ID, {
      type: 'bridge',
      missed: 'one',
      k: 5,
      page: 2,
      pageSize: 50,
    });
    expect(calls).toEqual([
      { sql: Q.get_run, params: [RUN_ID] },
      { sql: Q.run_results, params: [RUN_ID, 'bridge', 'one', 5, 50, 50] },
      { sql: Q.count_run_results, params: [RUN_ID, 'bridge', 'one', 5] },
      { sql: Q.missed_summary, params: [RUN_ID, 5] },
    ]);
    expect(maxActive()).toBe(1);
    expect(out).toMatchObject({
      runId: RUN_ID,
      k: 5,
      page: 2,
      pageSize: 50,
      total: 7,
      summary: [{ type: 'bridge', n: 80, foundAll: 50, missedOne: 20, missedBoth: 10 }],
      license: HOTPOTQA_LICENSE,
    });
    expect(out?.items[0].questionId).toBe(resultRow.question_id);
  });

  it('compare: null when either run is missing; b - a rows mapped; corpus flag from SQL', async () => {
    const B = '99999999-2222-4333-8444-555555555555';
    const missing = fakePool((sql, params) => (sql === Q.get_run && params[0] === B ? [] : []));
    expect(await missing.repo.compare(RUN_ID, B)).toBeNull();
    expect(missing.calls.map((c) => c.sql)).toEqual([Q.get_run]);

    const { repo, maxActive } = fakePool((sql, params) => {
      if (sql === Q.get_run) return [{ ...runRow, id: params[0] }];
      return [{ grp: 'overall', metric: 'mrr', a: 0.5, b: 0.75, delta: 0.25, same_corpus: false }];
    });
    const out = await repo.compare(RUN_ID, B);
    expect(out?.a.id).toBe(RUN_ID);
    expect(out?.b.id).toBe(B);
    expect(out?.sameCorpus).toBe(false);
    expect(out?.rows).toEqual([{ group: 'overall', metric: 'mrr', a: 0.5, b: 0.75, delta: 0.25 }]);
    expect(maxActive()).toBe(1);
  });

  it('compare: with no common metric, sameCorpus falls back to the corpus hashes', async () => {
    const { repo } = fakePool((sql) => (sql === Q.get_run ? [runRow] : []));
    expect((await repo.compare(RUN_ID, RUN_ID))?.sameCorpus).toBe(true);
  });

  it('maps statement_timeout (57014) to a retryable 503 with a fixed body', async () => {
    const timeout = Object.assign(new Error('canceling statement due to statement timeout'), {
      code: '57014',
    });
    const { repo } = fakePool(() => timeout);
    const err = await repo.byId(RUN_ID).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ code: 'db_timeout', retryAfterS: 1 });
    expect((err as ApiError).getStatus()).toBe(503);
    expect(JSON.stringify((err as ApiError).getResponse())).not.toMatch(/canceling/);
  });
});
