import { defineConfig, devices, type Project } from '@playwright/test';

// Runs against the compose stack: `docker compose --profile e2e run --rm e2e`
// (BASE_URL=http://web:3000), or locally with BASE_URL=http://localhost:3000.
//
// What runs depends on the stack's state, chosen by the caller, never guessed by a test:
// - default: the ci fixture ingested and embedded with bge (the CI e2e job's stack).
//   Searches hit the real api and ml; /api/runs* is mocked where no runs are stored.
// - E2E_EVAL_RUNS=ci adds the `real-runs` project: Eval lab journeys on real stored runs.
//   Needs `ml-cli eval retrieval --subset ci` for fts, dense-bge-exact and hybrid-exact
//   first; the project fails (never skips) if they are missing.
// - E2E_SCREENSHOTS=1 adds `screenshots`: clean page captures into SCREENSHOT_DIR, on the
//   real-runs data. Not a test of behaviour; run it on purpose.
// - E2E_FAKE_LLM=1 adds the `ask` project (tests/ask*.spec.ts): Ask journeys through
//   web -> api -> the deterministic fake llama-server. Needs the stack started with
//   docker-compose.fake-llm.yml (see that file); without it the api answers Ask with 503.
//   Answers are picked by markers in the question (apps/api/test/fake-llm/server.ts).
// - E2E_FAULT=ml-down | no-index runs only the fault journey of that name, against a
//   stack the caller has broken on purpose (commands below).
//
// Commands (compose project already up, ci ingested and embedded):
//   docker compose --profile e2e run --rm e2e                                  # default
//   docker compose --profile e2e run --rm -e E2E_EVAL_RUNS=ci e2e              # + real runs
//   docker compose stop ml && docker compose --profile e2e run --rm -e E2E_FAULT=ml-down e2e; docker compose start ml
//   no-index: in db as postgres, ALTER INDEX rag.chunk_embedding_hnsw_<hash> RENAME TO x;
//     run with -e E2E_FAULT=no-index; rename it back.
//   screenshots: -e E2E_EVAL_RUNS=ci -e E2E_SCREENSHOTS=1 -e SCREENSHOT_DIR=/shots -v "$PWD/e2e/screenshots:/shots"
//
// Search budget: the api allows 30 searches per minute per client IP (READ/SEARCH limits in
// apps/api/src/config.ts) and the whole run is one client. Default + real-runs measured at
// 21 searches in the busiest 60 s (27 s run, no 429). Re-running within a minute can hit
// 429s: wait a minute between runs. New tests should reuse a page's search, not add more.
const fault = process.env.E2E_FAULT;
const evalRuns = process.env.E2E_EVAL_RUNS;
const chrome = { ...devices['Desktop Chrome'] };
const askSpecs = /\/ask[\w-]*\.spec\.ts$/;

const normal: Project[] = [
  {
    name: 'chromium',
    testIgnore: [/faults\.spec\.ts/, /real-runs\.spec\.ts/, /screenshots\.spec\.ts/, askSpecs],
    use: chrome,
  },
  ...(evalRuns ? [{ name: 'real-runs', testMatch: /real-runs\.spec\.ts/, use: chrome }] : []),
  ...(process.env.E2E_FAKE_LLM ? [{ name: 'ask', testMatch: askSpecs, use: chrome }] : []),
  ...(process.env.E2E_SCREENSHOTS
    ? [{ name: 'screenshots', testMatch: /screenshots\.spec\.ts/, use: chrome }]
    : []),
];

export default defineConfig({
  testDir: './tests',
  timeout: 30_000,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: !!process.env.CI,
  reporter: [['list'], ['html', { open: 'never', outputFolder: 'playwright-report' }]],
  use: {
    baseURL: process.env.BASE_URL ?? 'http://localhost:3000',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: fault
    ? [
        {
          name: `fault-${fault}`,
          testMatch: /faults\.spec\.ts/,
          grep: new RegExp(`@${fault}\\b`),
          use: chrome,
        },
      ]
    : normal,
});
