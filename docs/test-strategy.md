# Test strategy (ml service through M3; generation across all apps in M4)

What is tested at each level, what is deliberately not tested, and why. The api, web and
e2e suites (M1) are described in their own folders; this file covers `apps/ml`, and the
section "M4 test pass" covers generation in every app.

## How the suites run

| suite | where | command | needs |
|---|---|---|---|
| unit + integration | `ml-test` image, fresh migrated Postgres | `make test-ml` (CI job `test-ml`) | Docker |
| unit + cli + parity | ml-cli venv on the runner | CI job `ml-cli` (`REQUIRE_CLI_TESTS=1`, `REQUIRE_MODEL_TESTS=1`) | ranx, torch, pinned bge files |

Integration tests need a fresh database: the session fixture `embedded` deliberately
crashes a first embedding run and resumes it, which only works on an empty set. Each
run starts with `down -v`.

## Levels

**Unit (no database, no model files).** Pure logic with hand-computed values:
metrics (`test_metrics.py`: short lists, duplicates, 0/1/2/3 gold, nDCG ideal, the depth
cut, per-type aggregation, order-independent means, 200 property-style random cases),
`corpus_hash` stability and sensitivity, chunk uid, token reports, config validation,
run keys, vector hashes, batch building, pinned downloads (`hub.py` with a fake
`_download`: size and sha mismatch, stale and interrupted `.part` files, tampered cache)
and loaders that must verify files before any parser or session opens them.

**Integration (real Postgres 17 + pgvector, migrated by dbmate, real roles).** Anything
whose correctness depends on SQL, the planner or privileges:
- ingest atomicity, idempotence, replacement and cascade of runs and vectors;
- dense search against a numpy brute-force oracle, plan assertions (exact never uses
  HNSW, HNSW uses the embedder's own partial index), `hnsw.ef_search` applied and not
  leaked to the session, a second embedder never leaking into results;
- the embedding pipeline as the model sees it: batch bounds, resume, failed index build;
- `eval_run` completeness (every versioning field recomputed from its source), failed
  runs, the depth cut, the eval CLI;
- privileges: SECURITY DEFINER functions (owner, pinned `search_path`, EXECUTE only for
  ops, parameter bounds), ops without DDL, runtime roles read-only on every M2 table.

The embedder in integration tests is synthetic (`tests/integration/synthetic.py`: hashed
bag of words). It is deterministic and carries a real retrieval signal, so search and
eval behave like the real thing without 260 MB of models in the test image.

**Contract.** JSON fixtures shared with the api (`tests/contract/`), checked on both sides.

**Cross-implementation (cli).** Own metrics == ranx on fixed cases, random cases, a
recorded dev2000 run and at the depth cut; ONNX bge == sentence-transformers bge
(cosine > 0.9999) on fixture texts.

## Added in M3

- **RRF and rerank order** (`test_fusion.py`): fixed lists with hand-computed scores and
  fused orders, exact ties (permuted ranks sum to the same float via `math.fsum`, then the
  chunk id decides), input-order independence, duplicates refused, head/tail of the
  rerank reorder.
- **Served corpus with two corpora loaded** (`test_corpus_selection.py`, real Postgres):
  the ci fixture is ingested a second time as `full` for one module and deleted after.
  fts/dense/hybrid through the HTTP app return only the served corpus's chunk ids and its
  gold flags; no subset + two ready corpora is 503 `not_ready` with `corpus_ambiguous` in
  `/health`; a `loading` corpus is never served; dense refuses a corpus without vectors
  and an HNSW index shared by two corpora.
- **Served = evaluated**: for every ci question (<= 300 chars), live dense and hybrid top
  20 through `/retrieve` equal the eval's `retrieve_one` on the stored question vector.
- **Model lifecycle** (`test_api_live_dense.py`): health 503 while the model loads, then
  200 with `modelsLoaded`; warm-up happens once; a failed load keeps fts serving.
- **Eval paths and dashboard SQL** (`test_runs_queries.py`): hybrid and hybrid_rerank
  runs on ci (fake reranker with a known rule: the first top_n reordered, the tail
  untouched); every query in `tests/contract/runs_queries.sql` runs as `api_ro`, and the
  `missed=one|both` filters agree with the per-question metrics.
- **Gate rule** (`test_gate.py`): one question's worth passes, two fail; stale config or
  corpus fails; the committed baseline matches the current config hashes.
- **Config hashes**: the five M2 config hashes are pinned to the values in the stored run
  reports, so a schema change cannot silently orphan earlier runs.

## Deliberately not tested

- Real model quality and real dev2000 numbers in CI: too large and slow for the free
  runner (the ci gate is the CI signal, ADR-038); the recorded runs and the reports in `eval/reports` are the evidence, and the
  recorded-run test replays one of them.
- HNSW recall on the real corpus: measured once per decision (`ml eval ann`, ADR-035),
  not asserted in CI. Integration tests only check HNSW agrees with exact on the small
  synthetic corpus.
- Network downloads: `fetch` is tested with a fake `_download`; CI downloads only the
  pinned bge snapshot (cached) and re-verifies it.
- Timing values (latency, build time): recorded, never asserted, except "present and
  non-negative".
- granite on torch end to end: covered by the loader contract test (offline,
  safetensors only, verified first) and by the stored runs, not by a CI model run.

## Rules the suites follow

- Deterministic: fixed seeds, synthetic vectors from sha256 of words, no wall clock in
  assertions, no network.
- Tests that change shared data work in a transaction that is rolled back. Use
  `conn.transaction(force_rollback=True)` around code that opens its own
  `conn.transaction()`: on a fresh connection that inner block is the outermost one and
  commits (lessons.md).
- A known product bug is a strict `xfail` with the reason in the marker
  (`raises=AssertionError`, preconditions via `pytest.fail`), so it cannot pass for the
  wrong reason and turns red when fixed.
- New tests were checked against single-line mutants of the code they protect.

## Known open xfails (2026-12-05)

- `test_two_embedders_never_share_an_index_name`: `rag.embedding_index_name` maps `.` and
  `-` to `_`; two valid ids that differ only there share one index name.
- `test_a_question_that_lost_all_gold_is_still_counted`: a question whose gold was all
  dropped at ingest is silently left out of runs (inner join on `question_gold`).

Fixed on 2026-12-07 (data-engineer), now ordinary passing tests: the four M3 xfails
`test_a_failed_model_load_is_not_a_retryable_answer` (a failed model load is permanent:
422 `config_unavailable`, no Retry-After), `test_exit_2_when_the_database_is_unreachable`
(`psycopg.Error` is a setup error, exit 2),
`test_a_baseline_that_is_json_but_not_an_object_is_refused_before_any_work` (baseline
shape validated before any work, exit 2) and
`test_a_baseline_that_gates_fewer_metrics_than_the_gate_is_stale` (the gated set comes
from code).

## M3 test pass (test-engineer, 2026-12-07)

Added on top of the M3 suites, per layer:
- ml unit: `test_fusion_edges.py` (k=60 boundaries by hand, including the exact tie of
  rank 62 in both lists vs rank 1 in one), `test_api_health_states.py` (every per-config
  state -> status, code, Retry-After and /health entry; transitions embedding -> ready,
  ready -> shared_index -> ready, corpus appears, db back, all without a restart),
  `test_gate_edges.py` (one question's worth for every count at n = 20/80/100, just
  over/under per group, tiny groups, stale baselines, CLI exit codes 0/1/2 with
  ingest/embed/eval faked), `test_rerank_loading.py` (verify before load, offline,
  safetensors, no remote code, 512 cap, passage-side truncation, determinism, oversize
  pairs), `test_served_corpus_contract.py`.
- contract: `tests/contract/served_corpus_cases.json`, checked by ml and by the api's
  `served-corpus.spec.ts`: SERVE_SUBSET parsing and the none/one/ambiguous rule, on top
  of the SQL text comparison.
- api: DTO bounds and id edge cases; `test/integration/runs-edges.int-spec.ts`
  (self-compare is all zeros, swapped compare negates deltas, gold outside k / beyond
  depth, nFound and the summary at every k, page bounds end to end).
- web: `lib/proxy-runs-edges.test.ts` (non-canonical numbers, encoded separators,
  `missed=all` never proxied), `CompareView.deltas.test.tsx` (sign, colour, rounding to
  zero, API delta shown even when it is not b - a), `FailureExplorer.edges.test.tsx`
  (rank = k vs k + 1, null rank with and without depth, API counts never recomputed).
Executed on 2026-12-07 once Docker was back: api integration (75 tests, including
runs-edges) passed against a throwaway Postgres. ml: `test-ml` (unit + integration on a
fresh Postgres) 853 passed, 23 skipped (the cli/model tests, which need torch); `ml-cli`
(unit + cli + parity with the pinned models, `REQUIRE_CLI_TESTS=1`,
`REQUIRE_MODEL_TESTS=1`) 589 passed, 0 skipped. The first ml run found the four bugs
listed under the known xfails above (fixed the same day) and one test-level issue: the
gate-boundary tests built baselines with a synthetic group `g`, which the gate now
refuses (the gated groups come from code); the helper maps `g` to `overall` with steady
bridge and comparison groups.

## M4 test pass (test-engineer, 2026-12-12)

M4 adds tests in every app, so this section also covers the api, web and e2e suites
for generation. The plan's M4 test list (plan.md section 13), checked against the code:

| plan item | where | level |
|---|---|---|
| prompt building | `apps/api/src/ask/prompt.spec.ts` (allowed keys, golden snapshot, order, schema per request), `budget.spec.ts` (token budget) | unit |
| citation parsing, JSON validation, malformed output | `apps/api/src/ask/output.spec.ts` (streamed answer split at every byte, `parseOutput` reasons, boundaries: 200 code points, 4 distinct citations, range edge), `apps/ml/tests/unit/test_genmetrics.py` (citation precision/recall) | unit |
| EM/F1 normalization | `test_genmetrics.py` (order of the official script, yes/no/noanswer rules, Counter overlap); once against the official `hotpot_evaluate_v1.py` on the stored gen200 answers (lessons.md) | unit, one-off check |
| NestJS e2e with a fake llama-server | `apps/api/test/ask.e2e-spec.ts` with `fake-llama.ts` (67 tests on 2026-12-13: stream, admission, output handling, breaker, cancellation, caps, stored answers, internal route and its lane G, privacy) | e2e (in process, real HTTP) |
| SSE proxy through web, no buffering | `apps/web/lib/route-ask.test.ts` (route handler, fake timers: 30 s stream event by event, 5 s headers, 125 s cap, abort forwarded); `e2e/tests/ask-smoke.spec.ts` "not compressed, not buffered" (the real `next start` server) | integration, e2e |
| Playwright ask with citations | `e2e/tests/ask-{smoke,journeys,errors,xss,a11y}.spec.ts` on the fake-llm container | e2e |

Rules for the api's ask e2e suite (it runs the api and the fake in one Node process,
over real sockets, with real timers):
- No fixed sleep stands in for progress. A generation that must still be running is
  held by the fake (`hold`) until the test has seen what it waits for; an ask that must
  not reach the slot is stopped at `/apply-template` (`holdTemplate`); the breaker's
  open time moves with an injected test clock; "released" is read from the timing row.
- Deadlines in `testConfig` are longer than any test (10 s), except in the test of that
  deadline. A short default deadline turned one host stall into a failed ask
  (lessons.md, "the api e2e flake").
- Robustness check for timing changes: run the suite while freezing the Jest processes
  for 0.3 to 0.9 s every 1 to 2 s (SIGSTOP/SIGCONT); CPU load alone does not show these
  races.

Deliberately not tested:
- Real model output quality in CI: gen200 runs are recorded (`eval/reports/dev2000/gen200/`),
  not repeated; CI uses the deterministic fake.
- `compress: false` in `next.config.ts` on its own: a web build with `compress: true`
  still streamed uncompressed (api sends `Cache-Control: no-transform`), so the e2e test
  guards the behaviour, not the flag.
- Timing values from llama.cpp: the fake's fixed numbers are checked for being passed
  through unchanged, never real speeds.

For the reviewer:
- `parseOutput` uses `JSON.parse`, which keeps the last of duplicate keys, while
  `AnswerStream` streams the first top-level `answer`. Output like
  `{"answer":"a","answer":"b","citations":[]}` streams "a" and ends with done answer
  "b". The JSON schema grammar should prevent it; no test pins either behaviour.
- An answer of only spaces passes `parseOutput` and becomes `answered` with an empty
  answer (trimmed after the length check). Product decision, not tested.
- ~~The `/internal/answer` part of ask.e2e still uses a 500 ms prompt phase to show that it
  waits for a public ask; the assertion (`maxConcurrent` 1) holds either way, so the test
  does not prove the waiting order.~~ Done 2026-12-13, see below (review S4).

### Lane G on `/internal/answer` (review S4, 2026-12-13)

ADR-041 lets `/internal/answer` skip the daily caps and the per-client rule but not lane
G. The old test only showed `maxConcurrent` 1 after a public ask with a 500 ms prompt
phase: a wall-clock race (if the public ask ended before the internal call reached llm,
a route without the lane passed too), one direction only, nothing about ordering,
capacity, or release. `ask.e2e-spec.ts`, describe "lane G applies to /internal/answer",
7 tests on a fake of their own that holds each generation by a tag in its question and
records the order llm received them in:
- internal behind public, and public behind internal (the public ask gets `queued`
  position 1); llm sees them in admission order, never two at once;
- three internal calls: FIFO, the third still waiting while the second runs;
- capacity (queueMax 1) shared both ways: two internal calls make a public ask and a
  third internal call 503 `busy` with Retry-After; two public asks make an internal
  call 503 `busy`;
- an internal caller that leaves mid-generation (llm notices 400 ms late): the queued
  public ask starts only after llm let go (drain), `maxConcurrent` 1;
- an llm failure (socket reset) on an internal call: it answers `error
  generator_unavailable`, the queued public ask then runs.

Progress is read from the shared lane's waiting count (`AskState.lane.stats()`) or the
public ask's `queued` event, each `until` also exits on "llm got a second request", so a
broken lane fails an assertion instead of a timeout. `afterEach` resolves every hold, so
a failing test does not leave Jest waiting.

Mutation check (each applied alone, then reverted; 7 new tests):
| mutant | killed |
|---|---|
| `answer.service.ts`: no `acquire` when `capKey === null` | 6 of 7 (the survivor, "public asks fill the capacity", is about admission, which this mutant keeps) |
| `ask.admission.ts`: internal tickets from a new `GenerationLane` | 7 of 7 |
| `answer.service.ts`: no drain when `capKey === null` | 1 of 7 (the disconnect test, the only one aimed at it) |

Not a useful mutant: removing either `ticket.release()` (`internal.controller.ts` or
`answer.service.ts`) alone, because the other still releases after `run()` (release is
idempotent), so behaviour does not change.

## M5 release bundles (data-engineer, 2026-12-22; ADR-022, ADR-051)

Three layers, cheapest first:
- `apps/ml/tests/unit/test_bundle_archive.py` (no database, part of `make test-ml`):
  one test per DB-4 refusal, each asserting the refusal code: uncommitted sha256 (the
  file is not even opened), wrong bundle sha256 (tar parsing patched to fail if
  reached), malformed committed hash files, a compressed tar, path traversal (`../`,
  absolute, `a/../../x`), symlinks, hard links, devices, directories, a symlink named
  `LICENSE`, unknown and duplicated members, a manifest naming an unknown table or a
  hostile column name, an oversized manifest, a NOTICE without CC BY-SA, a tampered data
  file, a gzip bomb (64 MiB of zeros declared as 2 KiB: refused before the first chunk
  is yielded), trailing data after the gzip stream, truncated or corrupt gzip, a raw
  sha256 mismatch, bad schema/table/column identifiers for every SQL builder, and
  `import_bundle` refusing with a connection double that fails on any use. "Nothing
  behind": directory listings before and after, no download file kept on a mismatch.
- `apps/ml/tests/integration/test_bundle_roundtrip.py` (throwaway Postgres of `make
  test-ml`, synthetic vectors): export of `ci`, import, verify, activate, then reads as
  ml_ro (search_path, corpus resolution, dense readiness through the copied functions,
  fts and dense results equal to the template's) and api_ro; re-import is a no-op;
  failures leave no schema and keep the runtime roles unchanged: orphan rows (COPY
  passes, foreign keys fail), a forced parity failure, a changed answer with recomputed
  file hashes (corpus_hash catches it), another migration version (refused before any
  row); an abandoned `importing` row and schema are cleaned up; activate, rollback and
  prune across three releases; privileges of the four definer functions, the
  `rag_release` role and the release log (ops cannot forge who/when or delete events).
- `.github/scripts/bundle-roundtrip.sh` (CI e2e job, last step): real bge vectors on a
  running stack; the template's ci corpus is deleted after activation, so dense search
  through web can only pass if ml and api read `rag_rN`. Rehearsed locally (15 s).

Not automated: serving `full` (only its runs are released), the VPS run (Hamza, `docs/deploy.md` step 11),
the Coolify one-shot invocation (assumption A3).

## M5 deploy checks (devops, 2026-12-23; ADR-052, ADR-053)

- `.github/scripts/check-compose-prod.test.mjs` (`make test-scripts`, CI lint job, 18 tests):
  mutations of `docker-compose.prod.yml` that must each fail: a missing placeholder in each
  of the nine services that need one for `POSTGRES_PASSWORD`, an empty placeholder, a new
  secret, a new service, a secret given to a service that does not use it, the wrong secret
  under the right key, a placeholder where the real value belongs, an `env_file`, another
  served corpus. Every run also asserts that no dummy secret is printed.
- Trivy waivers, by hand on the real scan: an expired date, a stale ID and an ID left out of
  the waiver each fail; the previous llm image (with pebble) still fails.
- `vps-check.sh`, by hand on a real engine with Coolify's rewrite simulated: see
  `docs/deploy.md`, "What is verified". It is not automated: CI has no Coolify.

## M5 measurement tools (sre, 2026-12-24; ADR-054)

- `scripts/measure-prod.test.mjs` (16 tests, a fake web origin): the plan stays under every
  production limit, stops at the daily caps, leaves out the warm-up and stored answers, keeps
  question and answer text out of the report, survives a lost search and an interruption, and
  gives no verdict on too few samples or without the timeouts.
- `scripts/vps-tools.test.mjs` (12 tests, a stub `docker`): the bench never runs beside llm or
  with too little memory, and llm is started again after a refusal, an out-of-memory kill, a
  SIGHUP and a Ctrl-C during `docker stop`; memory rules, log parsing, rate bounds. Both files run in CI, as does shellcheck.
- `loadtest/search-smoke.js` (k6) is run by hand, not in CI: it needs a running stack.
- By hand on a real engine: `docs/runbook.md` section 5.
