# Test strategy (ml service, through M3)

What is tested at each level, what is deliberately not tested, and why. The api, web and
e2e suites (M1) are described in their own folders; this file covers `apps/ml`.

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
