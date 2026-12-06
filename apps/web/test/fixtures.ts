import type {
  LatestRuns,
  QuestionDetail,
  QuestionPage,
  RunComparison,
  RunDetail,
  RunMetrics,
  RunPage,
  RunResultsPage,
  RunSummary,
  SearchResponse,
} from '@/lib/types';

/**
 * Test fixtures typed with the UI's interfaces. lib/contract.test.ts validates every one
 * of them against apps/api/openapi.json, and the component tests render them, so a field
 * the UI reads but the API does not send (or the reverse) fails a test.
 * The numbers are arbitrary test data, not measurements.
 */

export const LICENSE = {
  spdx: 'CC-BY-SA-4.0',
  attribution:
    'Questions and paragraphs from HotpotQA (Yang et al., 2018), licensed CC BY-SA 4.0; ' +
    'paragraph text from Wikipedia, CC BY-SA. Modified: paragraphs deduplicated and ' +
    'merged into a single pool.',
};

export const QID = '5adde3a45542997545bbbdc2';
export const RUN_DENSE = '0b6f3c4e-1d2a-4f5b-9c8d-7e6f5a4b3c2d';
export const RUN_HYBRID = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
export const RUN_RERANK = '11111111-2222-4333-8444-555555555555';
export const RUN_FTS = '66666666-7777-4888-9999-aaaaaaaaaaaa';

const result = (rank: number, chunkId: number, title: string, isGold: boolean, score: number) => ({
  chunkId,
  rank,
  score,
  title,
  text: `${title} is a test paragraph.`,
  sentences: [`${title} is a test paragraph.`, ' Second sentence.'],
  gold: { isGold, sentIds: isGold ? [0] : [] },
});

export const searchDense: SearchResponse = {
  config: 'dense',
  k: 10,
  results: [
    result(1, 11, 'Delmer Daves', true, 0.8123),
    result(2, 12, 'Jean-Pierre Jeunet', true, 0.7911),
    result(3, 13, 'Alien Resurrection', false, 0.7012),
  ],
  timingsMs: { embed: 8.4, dense: 3.1, total: 12.2 },
  license: LICENSE,
};

export const searchHybrid: SearchResponse = {
  ...searchDense,
  config: 'hybrid',
  timingsMs: { embed: 8.1, fts: 21.5, dense: 3.3, fuse: 0.2, total: 34.0 },
};

export const searchFts: SearchResponse = {
  config: 'fts',
  k: 10,
  results: [
    result(1, 13, 'Alien Resurrection', false, 0.1),
    result(2, 12, 'Jean-Pierre Jeunet', true, 0.05),
  ],
  timingsMs: { fts: 18.2, total: 19.0 },
  license: LICENSE,
};

export const questionDetail: QuestionDetail = {
  id: QID,
  text: 'Were Delmer Daves and Jean-Pierre Jeunet both film directors?',
  type: 'comparison',
  answer: 'yes',
  gold: [
    { chunkId: 11, title: 'Delmer Daves', sentIds: [0] },
    { chunkId: 12, title: 'Jean-Pierre Jeunet', sentIds: [0] },
  ],
};

export const questionPage: QuestionPage = {
  items: [{ id: QID, text: questionDetail.text, type: 'comparison' }],
  page: 1,
  total: 1,
};

const group = (n: number, base: number) => ({
  n,
  'both_hit@5': base - 0.1,
  'both_hit@10': base,
  'recall@10': base + 0.05,
  'hit@10': base + 0.1,
  mrr: base + 0.08,
  'ndcg@10': base + 0.02,
});

export const metrics = (o: number, b: number, c: number, p50?: number): RunMetrics => ({
  overall: group(2000, o),
  bridge: group(1600, b),
  comparison: group(400, c),
  depth: 100,
  ...(p50 !== undefined
    ? { latency_ms: { p50, p95: p50 * 2, mean: p50, host_label: 'dev-wsl' } }
    : {}),
});

const summary = (
  id: string,
  configName: string,
  config: RunSummary['config'],
  searchMode: RunSummary['searchMode'],
  liveAvailable: boolean,
  m: RunMetrics,
): RunSummary => ({
  id,
  kind: 'retrieval',
  configName,
  config: { name: configName, ...config },
  configHash: 'a1b2c3',
  searchMode,
  subset: 'dev2000',
  corpusSize: 19811,
  nQuestions: 2000,
  liveAvailable,
  metrics: m,
  codeVersion: 'a0ff69f',
  host: { label: 'dev-wsl' },
  createdAt: '2026-12-06T10:00:00.000Z',
});

export const runDense = summary(
  RUN_DENSE,
  'dense:bge',
  { retriever: 'dense', embedder: 'bge', search_mode: 'hnsw', description: 'dense, HNSW' },
  'hnsw',
  true,
  metrics(0.7, 0.65, 0.9, 11.5),
);
export const runHybrid = summary(
  RUN_HYBRID,
  'hybrid',
  { retriever: 'hybrid', embedder: 'bge', search_mode: 'hnsw', rrf_k: 60, candidates: 50 },
  'hnsw',
  true,
  metrics(0.55, 0.5, 0.85, 30),
);
export const runRerank = summary(
  RUN_RERANK,
  'hybrid_rerank',
  { retriever: 'hybrid', search_mode: 'hnsw', rerank: { model: 'granite-reranker', top_n: 20 } },
  'hnsw',
  false,
  metrics(0.6, 0.55, 0.88),
);
export const runFts = summary(
  RUN_FTS,
  'fts',
  { retriever: 'fts', search_mode: 'fts' },
  'fts',
  true,
  metrics(0.1, 0.08, 0.17, 20),
);

export const latestRuns: LatestRuns = { items: [runFts, runHybrid, runRerank, runDense] };

const detail = (s: RunSummary, corpusHash = 'c0ffee'): RunDetail => ({
  ...s,
  corpusHash,
  durationMs: 123456,
  modelRevisions: { bge: 'rev-1' },
  embeddingsHashes: { bge: 'emb-1' },
  runKey: `key-${s.id}`,
});

export const runDenseDetail = detail(runDense);
export const runHybridDetail = detail(runHybrid);
export const runRerankDetail = detail(runRerank);

export const runPage: RunPage = {
  items: [{ ...runDense, corpusHash: 'c0ffee', durationMs: null }],
  page: 1,
  pageSize: 20,
  total: 1,
};

export const comparison: RunComparison = {
  a: runDenseDetail,
  b: runHybridDetail,
  sameCorpus: true,
  rows: [
    { group: 'overall', metric: 'both_hit@10', a: 0.731, b: 0.581, delta: -0.15 },
    { group: 'overall', metric: 'mrr', a: 0.92, b: 0.68, delta: -0.24 },
    { group: 'overall', metric: 'n', a: 2000, b: 2000, delta: 0 },
    { group: 'bridge', metric: 'both_hit@10', a: 0.667, b: 0.506, delta: -0.161 },
    { group: 'bridge', metric: 'n', a: 1600, b: 1600, delta: 0 },
    { group: 'comparison', metric: 'both_hit@10', a: 0.88, b: 0.9, delta: 0.02 },
    { group: 'comparison', metric: 'n', a: 400, b: 400, delta: 0 },
  ],
};

export const resultsPage: RunResultsPage = {
  runId: RUN_DENSE,
  k: 10,
  items: [
    {
      questionId: QID,
      question: questionDetail.text,
      type: 'comparison',
      answer: 'yes',
      gold: [
        { chunkId: 11, title: 'Delmer Daves', rank: 1 },
        { chunkId: 12, title: 'Jean-Pierre Jeunet', rank: 37 },
      ],
      ranked: [
        { rank: 1, chunkId: 11, score: 0.81, title: 'Delmer Daves', isGold: true },
        { rank: 2, chunkId: 13, score: 0.7, title: 'Alien Resurrection', isGold: false },
        { rank: 11, chunkId: 14, score: 0.5, title: 'Outside k', isGold: false },
      ],
      nFound: 1,
      metrics: { 'both_hit@10': 0, mrr: 1 },
      timings: { retrieval_ms: 12.1 },
    },
    {
      questionId: '5a8b57f25542995d1e6f1371',
      question: 'Which magazine was started first?',
      type: 'bridge',
      answer: "Arthur's Magazine",
      gold: [
        { chunkId: 21, title: "Arthur's Magazine", rank: 4 },
        { chunkId: 22, title: null, rank: null },
      ],
      ranked: [{ rank: 4, chunkId: 21, score: 0.6, title: "Arthur's Magazine", isGold: true }],
      nFound: 1,
      metrics: {},
      timings: {},
    },
  ],
  page: 1,
  pageSize: 10,
  total: 25,
  summary: [
    { type: 'bridge', n: 1600, foundAll: 1100, missedOne: 450, missedBoth: 50 },
    { type: 'comparison', n: 400, foundAll: 360, missedOne: 38, missedBoth: 2 },
  ],
  license: LICENSE,
};
