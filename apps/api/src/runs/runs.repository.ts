import { Inject, Injectable } from '@nestjs/common';
import type { Pool } from 'pg';
import { HOTPOTQA_LICENSE } from '../common/license';
import { withDbErrors } from '../db/db-errors';
import { PG_POOL } from '../db/db.module';
import { loadRunsQueries } from './named-queries';
import type {
  CompareRow,
  MissedSummaryRow,
  RunDetail,
  RunListItem,
  RunPage,
  RunResultItem,
  RunResultsPage,
  RunSummary,
} from './runs.dto';

// All SQL comes from runs_queries.sql (shared with apps/ml, which runs it as api_ro in its
// integration suite). Every value is a $n bind parameter; nothing is built from strings.
const Q = loadRunsQueries();

type Json = Record<string, unknown>;

export interface RunRow {
  id: string;
  kind: string;
  config_name: string;
  config: Json;
  config_hash: string;
  search_mode: string;
  subset: string;
  corpus_size: number;
  corpus_hash?: string;
  n_questions: number;
  live_available: boolean;
  metrics: Json;
  code_version: string;
  host: Json;
  created_at: Date | string;
  duration_ms?: string | number | null;
  model_revisions?: Json;
  embeddings_hashes?: Json;
  run_key?: string;
}

export interface ResultRow {
  question_id: string;
  question: string;
  qtype: string;
  answer: string;
  gold_chunk_ids: (string | number)[];
  gold_ranks: (number | null)[];
  gold_titles: string[] | null;
  ranked_chunk_ids: (string | number)[];
  scores: number[];
  ranked_titles: string[] | null;
  metrics: Json | null;
  timings: Json | null;
  n_found: number;
}

export interface CompareSqlRow {
  grp: string;
  metric: string;
  a: number | null;
  b: number | null;
  delta: number | null;
  same_corpus: boolean;
}

export interface SummarySqlRow {
  qtype: string;
  n: number;
  found_all: number;
  missed_one: number;
  missed_both: number;
}

const obj = (v: unknown): Json => (typeof v === 'object' && v !== null ? (v as Json) : {});
const iso = (v: Date | string): string => (v instanceof Date ? v.toISOString() : String(v));
/** bigint columns arrive as strings from node-postgres; ids here are far below 2^53. */
const num = (v: string | number): number => Number(v);

export function toRunSummary(r: RunRow): RunSummary {
  return {
    id: r.id,
    kind: r.kind,
    configName: r.config_name,
    config: obj(r.config),
    configHash: r.config_hash,
    searchMode: r.search_mode,
    subset: r.subset,
    corpusSize: r.corpus_size,
    nQuestions: r.n_questions,
    liveAvailable: r.live_available,
    metrics: obj(r.metrics),
    codeVersion: r.code_version,
    host: obj(r.host),
    createdAt: iso(r.created_at),
  };
}

export function toRunListItem(r: RunRow): RunListItem {
  return {
    ...toRunSummary(r),
    corpusHash: r.corpus_hash ?? '',
    durationMs: r.duration_ms === null || r.duration_ms === undefined ? null : num(r.duration_ms),
  };
}

export function toRunDetail(r: RunRow): RunDetail {
  return {
    ...toRunListItem(r),
    modelRevisions: obj(r.model_revisions),
    embeddingsHashes: obj(r.embeddings_hashes),
    runKey: r.run_key ?? '',
  };
}

/** Titles come from a join; if a chunk were missing the arrays would no longer line up,
 * so titles are only used when the lengths match (null otherwise, never shifted). */
function aligned(titles: string[] | null, n: number): (string | null)[] {
  return titles && titles.length === n ? titles : Array<null>(n).fill(null);
}

export function toResultItem(r: ResultRow): RunResultItem {
  const goldIds = r.gold_chunk_ids.map(num);
  const goldTitles = aligned(r.gold_titles, goldIds.length);
  const rankedIds = r.ranked_chunk_ids.map(num);
  const rankedTitles = aligned(r.ranked_titles, rankedIds.length);
  const goldSet = new Set(goldIds);
  return {
    questionId: r.question_id,
    question: r.question,
    type: r.qtype,
    answer: r.answer,
    gold: goldIds.map((chunkId, i) => ({
      chunkId,
      title: goldTitles[i],
      rank: r.gold_ranks[i] ?? null,
    })),
    ranked: rankedIds.map((chunkId, i) => ({
      rank: i + 1,
      chunkId,
      score: Number(r.scores[i]),
      title: rankedTitles[i],
      isGold: goldSet.has(chunkId),
    })),
    nFound: r.n_found,
    metrics: obj(r.metrics),
    timings: obj(r.timings),
  };
}

export function toCompareRow(r: CompareSqlRow): CompareRow {
  return { group: r.grp, metric: r.metric, a: r.a, b: r.b, delta: r.delta };
}

export function toSummaryRow(r: SummarySqlRow): MissedSummaryRow {
  return {
    type: r.qtype,
    n: r.n,
    foundAll: r.found_all,
    missedOne: r.missed_one,
    missedBoth: r.missed_both,
  };
}

export interface ListRunsFilter {
  kind?: string;
  subset?: string;
  page: number;
  pageSize: number;
}

export interface ResultsFilter {
  type?: string;
  missed?: string;
  k: number;
  page: number;
  pageSize: number;
}

@Injectable()
export class RunsRepository {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  list(f: ListRunsFilter): Promise<RunPage> {
    return withDbErrors(async () => {
      const filter = [f.kind ?? null, f.subset ?? null];
      const [rows, count] = await Promise.all([
        this.pool.query<RunRow>(Q.list_runs, [...filter, f.pageSize, (f.page - 1) * f.pageSize]),
        this.pool.query<{ total: number }>(Q.count_runs, filter),
      ]);
      return {
        items: rows.rows.map(toRunListItem),
        page: f.page,
        pageSize: f.pageSize,
        total: count.rows[0]?.total ?? 0,
      };
    });
  }

  latest(subset?: string): Promise<RunSummary[]> {
    return withDbErrors(async () => {
      const rows = await this.pool.query<RunRow>(Q.latest_runs, [subset ?? null]);
      return rows.rows.map(toRunSummary);
    });
  }

  byId(id: string): Promise<RunDetail | null> {
    return withDbErrors(async () => {
      const rows = await this.pool.query<RunRow>(Q.get_run, [id]);
      return rows.rows[0] ? toRunDetail(rows.rows[0]) : null;
    });
  }

  /** null if either run does not exist (or is not complete). Queries run one after the
   * other: the pool has 4 connections and one request should not take them all. */
  compare(
    a: string,
    b: string,
  ): Promise<{ a: RunDetail; b: RunDetail; sameCorpus: boolean; rows: CompareRow[] } | null> {
    return withDbErrors(async () => {
      const runA = await this.byId(a);
      const runB = runA ? await this.byId(b) : null;
      if (!runA || !runB) return null;
      const rows = await this.pool.query<CompareSqlRow>(Q.compare_runs, [a, b]);
      const sameCorpus = rows.rows[0]?.same_corpus ?? runA.corpusHash === runB.corpusHash;
      return { a: runA, b: runB, sameCorpus, rows: rows.rows.map(toCompareRow) };
    });
  }

  /** null if the run does not exist (or is not complete). Sequential, as in compare. */
  results(runId: string, f: ResultsFilter): Promise<RunResultsPage | null> {
    return withDbErrors(async () => {
      const run = await this.pool.query<{ id: string }>(Q.get_run, [runId]);
      if (!run.rows[0]) return null;
      const filter = [runId, f.type ?? null, f.missed ?? null, f.k];
      const rows = await this.pool.query<ResultRow>(Q.run_results, [
        ...filter,
        f.pageSize,
        (f.page - 1) * f.pageSize,
      ]);
      const count = await this.pool.query<{ total: number }>(Q.count_run_results, filter);
      const summary = await this.pool.query<SummarySqlRow>(Q.missed_summary, [runId, f.k]);
      return {
        runId,
        k: f.k,
        items: rows.rows.map(toResultItem),
        page: f.page,
        pageSize: f.pageSize,
        total: count.rows[0]?.total ?? 0,
        summary: summary.rows.map(toSummaryRow),
        license: HOTPOTQA_LICENSE,
      };
    });
  }
}
