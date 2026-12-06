// UI-side types of the public API. Source of truth: apps/api/openapi.json; the contract
// test (lib/contract.test.ts) validates the fixtures typed with these interfaces against it.
// jsonb fields (config, metrics, host, per-question metrics/timings) keep their stored
// snake_case keys; everything else is camelCase.

export type LiveConfig = 'fts' | 'dense' | 'hybrid';
export type QuestionType = 'bridge' | 'comparison';
export type Group = 'overall' | QuestionType;
export type Subset = 'ci' | 'dev2000' | 'gen200' | 'full';

export interface SearchResult {
  chunkId: number;
  rank: number;
  score: number;
  title: string;
  text: string;
  sentences: string[];
  gold?: { isGold: boolean; sentIds: number[] };
}

/** Per-stage timings in ms, measured in ml-serve. Keys depend on the config:
 * fts {fts,total}; dense {embed,dense,total}; hybrid {embed,fts,dense,fuse,total}. */
export interface SearchTimings {
  embed?: number;
  fts?: number;
  dense?: number;
  fuse?: number;
  total: number;
}

export interface License {
  spdx: string;
  attribution: string;
}

export interface SearchResponse {
  config: string;
  k: number;
  results: SearchResult[];
  timingsMs: SearchTimings;
  license: License;
}

export interface QuestionItem {
  id: string;
  text: string;
  type: QuestionType;
}

export interface QuestionPage {
  items: QuestionItem[];
  page: number;
  total: number;
}

export interface QuestionDetail extends QuestionItem {
  answer: string;
  gold: { chunkId: number; title: string; sentIds: number[] }[];
}

export interface ApiErrorBody {
  code: string;
  message: string;
}

/** One metric group as stored: metric name (both_hit@10, mrr, ...) -> value, plus n. */
export type MetricGroup = { n?: number } & Record<string, number>;

export interface RunMetrics {
  overall?: MetricGroup;
  bridge?: MetricGroup;
  comparison?: MetricGroup;
  latency_ms?: { p50?: number; p95?: number; mean?: number; host_label?: string };
  [key: string]: unknown;
}

export interface RunConfig {
  name?: string;
  retriever?: string;
  embedder?: string;
  search_mode?: string;
  description?: string;
  rerank?: { model?: string; top_n?: number };
  [key: string]: unknown;
}

export interface RunSummary {
  id: string;
  kind: 'retrieval' | 'generation';
  configName: string;
  config: RunConfig;
  configHash: string;
  searchMode: 'fts' | 'exact' | 'hnsw';
  subset: string;
  corpusSize: number;
  nQuestions: number;
  liveAvailable: boolean;
  metrics: RunMetrics;
  codeVersion: string;
  host: Record<string, unknown>;
  createdAt: string;
}

export interface RunListItem extends RunSummary {
  corpusHash: string;
  durationMs: number | null;
}

export interface RunPage {
  items: RunListItem[];
  page: number;
  pageSize: number;
  total: number;
}

export interface LatestRuns {
  items: RunSummary[];
}

export interface RunDetail extends RunListItem {
  modelRevisions: Record<string, unknown>;
  embeddingsHashes: Record<string, unknown>;
  runKey: string;
}

export interface CompareRow {
  group: Group;
  metric: string;
  a: number | null;
  b: number | null;
  delta: number | null;
}

export interface RunComparison {
  a: RunDetail;
  b: RunDetail;
  sameCorpus: boolean;
  rows: CompareRow[];
}

export interface GoldHit {
  chunkId: number;
  title: string | null;
  rank: number | null;
}

export interface RankedHit {
  rank: number;
  chunkId: number;
  score: number;
  title: string | null;
  isGold: boolean;
}

export interface RunResultItem {
  questionId: string;
  question: string;
  type: QuestionType;
  answer: string;
  gold: GoldHit[];
  ranked: RankedHit[];
  nFound: number;
  metrics: Record<string, unknown>;
  timings: Record<string, unknown>;
}

export interface MissedSummaryRow {
  type: QuestionType;
  n: number;
  foundAll: number;
  missedOne: number;
  missedBoth: number;
}

export interface RunResultsPage {
  runId: string;
  k: number;
  items: RunResultItem[];
  page: number;
  pageSize: number;
  total: number;
  summary: MissedSummaryRow[];
  license: License;
}
