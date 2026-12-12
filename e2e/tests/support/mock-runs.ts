import type { Page } from '@playwright/test';

// /api/runs* fulfilled in the browser, for stacks without stored eval runs (the CI e2e
// job today). Shapes follow apps/api/openapi.json (the web contract test checks the same
// shapes). The numbers are arbitrary test data; QID is a real ci-fixture question.
export const DENSE = '0b6f3c4e-1d2a-4f5b-9c8d-7e6f5a4b3c2d';
export const HYBRID = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
export const QID = '5adde3a45542997545bbbdc2';
const LICENSE = { spdx: 'CC-BY-SA-4.0', attribution: 'HotpotQA (Yang et al., 2018), CC BY-SA 4.0' };

const group = (n: number, v: number) => ({
  n,
  'both_hit@10': v,
  'recall@10': v,
  'hit@10': v,
  mrr: v,
  'ndcg@10': v,
});
const run = (id: string, configName: string, retriever: string, v: number) => ({
  id,
  kind: 'retrieval',
  configName,
  config: { name: configName, retriever, search_mode: 'hnsw' },
  configHash: 'h',
  searchMode: 'hnsw',
  subset: 'dev2000',
  corpusSize: 100,
  corpusHash: 'c',
  nQuestions: 2,
  liveAvailable: true,
  metrics: { overall: group(2, v), bridge: group(1, v), comparison: group(1, v), depth: 100 },
  codeVersion: 'test',
  host: { label: 'e2e' },
  createdAt: '2026-12-06T00:00:00.000Z',
  durationMs: 1,
  modelRevisions: {},
  embeddingsHashes: {},
  runKey: 'k',
});

export async function mockRuns(page: Page) {
  const dense = run(DENSE, 'dense:bge', 'dense', 0.75);
  const hybrid = run(HYBRID, 'hybrid', 'hybrid', 0.5);
  await page.route('**/api/runs/**', async (route) => {
    const url = new URL(route.request().url());
    let body: unknown;
    if (url.pathname === '/api/runs/latest') body = { items: [hybrid, dense] };
    else if (url.pathname === '/api/runs/compare')
      body = {
        a: dense,
        b: hybrid,
        sameCorpus: true,
        rows: [
          { group: 'overall', metric: 'both_hit@10', a: 0.75, b: 0.5, delta: -0.25 },
          { group: 'overall', metric: 'n', a: 2, b: 2, delta: 0 },
          { group: 'bridge', metric: 'both_hit@10', a: 0.75, b: 0.5, delta: -0.25 },
          { group: 'comparison', metric: 'both_hit@10', a: 0.75, b: 0.5, delta: -0.25 },
        ],
      };
    else if (url.pathname === `/api/runs/${DENSE}`) body = dense;
    else if (url.pathname === `/api/runs/${DENSE}/results`)
      body = {
        runId: DENSE,
        k: 10,
        items: [
          {
            questionId: QID,
            question: 'Were Delmer Daves and Jean-Pierre Jeunet both film directors?',
            type: 'comparison',
            answer: 'yes',
            gold: [
              { chunkId: 1, title: 'Jean-Pierre Jeunet', rank: 2 },
              { chunkId: 2, title: 'Delmer Daves', rank: null },
            ],
            ranked: [
              { rank: 1, chunkId: 3, score: 0.9, title: 'Alien Resurrection', isGold: false },
              { rank: 2, chunkId: 1, score: 0.8, title: 'Jean-Pierre Jeunet', isGold: true },
            ],
            nFound: 1,
            metrics: {},
            timings: {},
          },
        ],
        page: 1,
        pageSize: 10,
        total: 1,
        summary: [{ type: 'comparison', n: 1, foundAll: 0, missedOne: 1, missedBoth: 0 }],
        license: LICENSE,
      };
    if (body === undefined)
      return route.fulfill({ status: 404, json: { code: 'not_found', message: 'Not found.' } });
    return route.fulfill({ status: 200, json: body });
  });
}
