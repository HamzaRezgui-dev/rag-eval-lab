# Lessons

What broke, why, and how it was fixed. Newest at the bottom. This is interview material:
be specific, include the evidence (error message, metric before and after, commit).

## Template

### YYYY-MM-DD: <short title>
- Milestone: M?
- What happened: <symptom, error, or surprising number>
- Root cause: <what was actually wrong>
- Fix: <what changed, with commit SHA>
- Evidence: <test, metric, or log that proves the fix>
- Lesson: <what I would do differently next time>

## Measurements log

Real numbers only, each with date, host (dev machine / CI / VPS), build or commit,
and settings (threads, context size, k).

| Date | Host | What | Value | Settings | Commit |
|---|---|---|---|---|---|
| 2026-12-05 | dev machine (WSL2, Docker Desktop 4.87 / Engine 29.7.2, 16 threads) | ci ingest | 100 questions, 994 paragraph slots, 992 documents (2 duplicates merged), 0 titles with differing text, 200 gold links, 0 missing gold titles | `ops ingest --subset ci` | ed09813 |
| 2026-12-05 | dev machine | FTS OR, median query time over the 100 ci questions | 11.1 ms (k=10), 8.5 ms (k=5) | `compare-fts`, ml container, cpuset 0, 992 chunks | ed09813 |
| 2026-12-05 | dev machine | FTS AND (plainto_tsquery), median query time | 3.0 ms (k=10) | same | ed09813 |
| 2026-12-05 | dev machine | first search through api -> ml -> db (cold) | fts 168 ms, ml total 258 ms | one request, cold pool | 78bfcb1 |

## Entries

### 2026-12-05: FTS with AND semantics finds nothing for 95 of 100 questions
- Milestone: M1
- What happened: the plan asked to compare `plainto_tsquery` (AND of all terms) with an
  OR query built from the question's lexemes. Measured on the ingested `ci` subset
  (100 questions, 992 paragraphs), `compare-fts`, same `ts_rank_cd` ranking:

  | k=10 | AND (`plainto_tsquery`) | OR (`or_tsquery`) |
  |---|---|---|
  | questions with zero results | 95 / 100 | 0 / 100 |
  | mean rows matched per query | 0.1 | 231.5 |
  | hit@10 overall | 0.04 | 0.89 |
  | both_hit@10 overall | 0.01 | 0.43 |
  | recall@10 overall | 0.025 | 0.66 |
  | MRR@10 overall | 0.04 | 0.569 |
  | hit@10 bridge / comparison | 0.05 / 0.00 | 0.875 / 0.95 |
  | both_hit@10 bridge / comparison | 0.0125 / 0.00 | 0.40 / 0.55 |

  At k=5 (OR): hit 0.73, both_hit 0.20, recall 0.465, MRR 0.547.
- Root cause: a multi-hop question has 10 to 20 content words; no single paragraph
  contains all of them, so an AND query almost never matches.
- Fix: `rag.or_tsquery(question, 32)` in migration 20261205120000: lexemes from
  `to_tsvector('english', question)` in question order, at most 32, each quoted with
  tsquery's own rules, joined with `|`, cast to `tsquery`. The question is the only bind
  parameter; no application code builds query syntax (static test `test_sql_safety.py`,
  hostile-input fixture in `test_hostile_fts.py`). Commit 37e5753.
- Evidence: the table above (`docker compose exec ml python -m rag_eval_ml compare-fts`).
  These are preliminary numbers from a 100-question subset; the M2 metrics module
  (cross-checked with ranx) replaces them.
- Lesson: check the semantics of the convenience function before using it as a baseline;
  a weak baseline for the wrong reason inflates every later "improvement".

### 2026-12-05: `ts_rank_cd` has no IDF, so a common word can outrank a rare name
- Milestone: M1
- What happened: for "Are both Delmer Daves and Jean-Pierre Jeunet film directors?" the
  gold "Jean-Pierre Jeunet" paragraph ranks 2nd, but the gold "Delmer Daves" paragraph is
  not in the top 14. Above it are film articles ("Broken Arrow (1950 film)", "3:10 to Yuma
  (1957 film)") that repeat "film" several times.
- Root cause: `ts_rank_cd` scores cover density of matched terms, with no inverse
  document frequency: "film" (in most paragraphs) counts like "delmer" (in one). The short
  Delmer Daves paragraph contains "director" but not "film".
- Fix: none in M1, by design: this is the documented "BM25-like but not BM25" limit
  (ADR-008). The integration test pins the behavior so a later change is visible. The M3
  bm25s reference run will show how much of the gap is IDF.
- Lesson: keep a known failure as a test fixture; it is the best explanation of why hybrid
  retrieval exists.

### 2026-12-05: Next.js 16.5 sets X-Forwarded-For only when it is absent (threat model V2)
- Milestone: M1
- What happened: the rate-limit key depends on whether the Next.js standalone server
  rewrites `X-Forwarded-For` before the route handler reads it.
- Root cause / evidence: `next/dist/server/base-server.js` line 620:
  `req.headers['x-forwarded-for'] ??= socket.remoteAddress`. Probed through the running
  stack: 31 searches with `X-Forwarded-For: 203.0.113.50` -> the 31st is 429; the same
  rightmost entry with a forged left entry is still 429; a different rightmost entry gets
  its own bucket (200); a client-sent `X-Client-IP` is overwritten (still 429); with no
  XFF at all, Next fills in the socket address (31st request 429, not the 10/min unknown
  bucket).
- Fix: none needed. Behind Traefik, which always sets XFF, Next leaves it untouched, so
  the rightmost entry is the peer Traefik saw. Rule stays "rightmost", not "second from
  the right". M5 must still confirm Traefik's `forwardedHeaders` setting (V1).
- Lesson: read the framework source of the pinned version for header handling; docs
  rarely say "only if absent".

### 2026-12-05: Docker CLI missing in WSL; files from containers came out root-owned
- Milestone: M1
- What happened: `docker` in WSL printed "could not be found in this WSL 2 distro"
  (Docker Desktop's WSL integration is off for this distro). Lock files written by a
  container through a bind mount were owned by root.
- Fix: used the Windows CLI (`docker.exe`) through WSL interop, which talks to the same
  Docker Desktop engine; compose works with WSL paths. Containers that write into the repo
  run with `--user 1000:1000`. The project itself only needs Docker Engine >= 24 and
  Compose v2 (recommendation stands: Docker Engine inside WSL, plan.md open question 6).
- Lesson: check `docker version` (client and server) before planning any run.

### 2026-12-05: Newest majors were the wrong default (NestJS 12, TypeScript 7)
- Milestone: M1
- What happened: NestJS 12 is ESM-only (`"type": "module"`), and TypeScript 7 is outside
  the peer ranges of ts-jest (`<7`), typescript-eslint (`<6.1`) and Nest CLI (`~6.0`).
- Fix: NestJS 11.2.12 + TypeScript 6.0.3 (ADR-031). Checked with `npm view <pkg>
  peerDependencies` before writing code.
- Lesson: read `type` and peer ranges first; "latest" is not "compatible".

### 2026-12-05: small breakages while building
- psycopg_pool 3.3: `ConnectionPool(..., wait=False)` raised `TypeError` at startup (the
  container restarted). `wait` belongs to `open()`, not the constructor. Removed it; the
  ml container's health check caught it within seconds.
- pytest in the image: `conftest.py` used `Path(__file__).parents[3]`, which does not
  exist under `/app/tests`. Fixed by checking the depth; fixtures dir comes from
  `FIXTURES_DIR` in the image.
- React hooks lint (`react-hooks/set-state-in-effect`) rejected an effect that called an
  async loader. Restructured: the effect fetches, and state is set in the promise
  callback with a cancellation flag.
- Trivy's license scanner flagged LGPL as "restricted" (HIGH): psycopg and the libvips
  binaries of sharp (optional dependency of next). LGPL is OSI-approved and allowed;
  recorded in `trivy.yaml` with the reason. Compound SPDX expressions
  ("Apache-2.0 AND LGPL-3.0-or-later") had to be listed separately.

### 2026-12-05: freshly pinned base images still failed the image scan
- Milestone: M1
- What happened: Trivy 0.77.0 (`--severity HIGH,CRITICAL --ignore-unfixed`) on the first
  builds found fixable findings in every image: api 25, web 25, ml 6, db 33, migrate 13.
- Root cause: (1) Debian 12 / Alpine packages (pam, zstd, zlib, busybox, openssl) fixed
  after the pinned upstream digests were built; (2) `tar` inside npm, which the Node images
  ship but the runtime never uses; (3) `gosu` in the Postgres image, built with an old Go
  standard library (never executed here: the container runs as `postgres`); (4) the
  mariadb, sqlite and postgres CLI clients in the dbmate image, used only for schema dumps,
  which are disabled.
- Fix: OS package upgrades in each runtime stage, npm/corepack removed from the Node
  runtimes, gosu removed and `USER postgres` set in the db image, unused clients removed
  from the migrate image. Trade-off recorded in decisions.md (builds are not bit-for-bit
  reproducible).
- Evidence: rescan of all five rebuilt images: Trivy exit code 0 for each. The CI `images`
  job runs the same scan and fails on any fixable HIGH/CRITICAL.
- Lesson: pinning a digest freezes its CVEs too; scan what you build, and delete what the
  runtime does not need instead of patching it.

### 2026-12-05: green locally, red on the first CI run (ml readiness 503 after ingest)
- Milestone: M1 (first GitHub Actions run, e2e job, step "Health checks")
- What happened: every suite passed locally, but on the runner ml-serve's `/health`
  answered 503 about 28 s after the stack started. The ml log showed
  `discarding closed connection: <psycopg.Connection [BAD]>` and then `/health 503`.
  `/api/health` said ml was fine: it only checks ml liveness.
- First hypothesis, wrong: `idle_in_transaction_session_timeout = 10s` on ml_ro killed an
  idle pooled connection. Locally the connection sat in state `idle` (not idle in
  transaction) for 30+ s and `/health` stayed 200.
- Root cause, two parts:
  1. Trigger (CI only): in the ingest step, `docker compose run --rm ops ...` printed
     `Container rag-eval-lab-db-1 Recreate` / `Recreated` (also migrate). The db log
     after it starts with "Database directory appears to contain a database; Skipping
     initialization": a new container on the same volume, so every existing connection
     was cut. The runner has Docker Compose 2.38.2; locally (Compose v5.4.0) the same
     command does not recreate anything. Why 2.38 judged db "diverged" was not
     reproduced locally (running Compose 2.38 against the local engine needed mounting
     the Docker socket into a container, which was not allowed), so that part rests on
     the CI log.
  2. Bug (everywhere): ml-serve's psycopg pool handed out the dead connection, and the
     first request after any database restart failed with 503 (`/health`, and `/retrieve`
     as `db_unavailable`). In production that means a false "not ready" after a db
     restart, redeploy or OOM kill. Reproduced locally with `docker compose restart db`:
     first ml `/health` 503, second 200.
- Fix:
  - `ConnectionPool(..., check=ConnectionPool.check_connection)`: connections are
    validated on checkout, so a dead one is replaced, not used (commit c69711c).
  - CI and docs ingest with `run --rm --no-deps`: the stack is already up and migrated,
    so `run` has no reason to touch db or migrate (commits fde8201, and the docs commit).
  - api: node-postgres already evicts idle clients the server closed; pinned with a test
    (145d250).
  - CI hygiene found while reading the log: throwaway passwords are masked
    (`::add-mask::`) before export; a missing Playwright report no longer warns.
- Evidence: new integration tests terminate the pool's own backends (a role may
  terminate its own sessions, no superuser needed), then require 200. ml: 2 failed before
  (503, `db_unavailable`), 2 passed after; api: 5/5 runs pass. Live check after the fix:
  `docker compose restart db`, then ml `/health` 200 on the first request.
- Lesson: a readiness check that fails once per dead pooled connection turns every
  database restart into a false outage. Validate pooled connections on checkout, and
  test recovery by killing connections, not only by idling. And CI is a different
  environment (here: another Compose version), so read the whole log before trusting
  the first plausible cause.

### 2026-12-05: the second CI run failed on a check that could never pass
- What broke: the "Only web publishes a port" step compared `jq` output to `'["web"]'`.
  `jq` pretty-prints by default (`[`, `  "web"`, `]` on three lines), so the comparison
  was always false, even with the correct compose file.
- Why it wasn't caught: `jq` isn't installed in the dev WSL, so the review re-ran the
  same check in Python, which proved the logic but not the exact shell line.
- Fix: `jq -c` (compact output), and the step now prints what it found before testing.
- Lesson: when a CI step can't run locally, the substitute check doesn't prove the step.
  Make assertions print their actual value so a failure explains itself.
- Result: the third run was green on all 7 jobs (run 47553457167).

### 2026-12-06: the "exact" dense query was served by the HNSW index
- Milestone: M2
- What happened: `ORDER BY embedding <=> q, chunk_id LIMIT 50` (meant as exact search,
  the CI and ANN reference) returned 40 rows instead of 50 in the integration test, and
  `EXPLAIN` showed `Index Scan using chunk_embedding_hnsw_...` under an Incremental Sort.
- Root cause: a second sort key does not stop the planner from using the HNSW index for
  the first key; it sorts each group of equal distances afterwards (Incremental Sort).
  The index scan returns at most `hnsw.ef_search` rows (default 40), so "exact" was both
  approximate and truncated.
- Fix: distances are computed in a `MATERIALIZED` CTE and ordered outside it, so no index
  can supply the order. The integration test asserts the exact plan contains no HNSW
  index and the HNSW plan uses the partial index (ADR-006).
- Evidence: `test_exact_search_orders_by_distance_then_id` (40 != 50 before, passes
  after); `test_planner_uses_the_partial_hnsw_index_only_in_hnsw_mode`.
- Lesson: "I wrote a two-key ORDER BY, so it must be a full sort" is a belief about the
  planner, not a fact. Assert the plan.

### 2026-12-06: two OOM kills in the batch path, one of them hidden by my own shell
- Milestone: M2
- What happened (1): `ingest --subset full --dry-run` exited with 137 at the ml-cli
  3 GB limit. `tokenizers.encode_batch` over all 66,581 paragraphs keeps every
  `Encoding` (ids, tokens, offsets, masks) alive until the list is dropped.
  Fix: count in slices of 1,024 texts and keep only the lengths; the cgroup
  `memory.peak` is now printed: 498 MB for the full dry run.
- What happened (2): the first bge embedding of dev2000 "finished" but left the set in
  status `embedding` with 19,200 of 19,327 vectors. The last two batches hold the
  longest paragraphs (batches were 64 texts sorted by length, padded to 512 tokens;
  attention scores alone are about 64 x 12 heads x 512^2 x 4 B = 800 MB per layer).
  The process died; my wrapper `( time ... ) > log; grep ... | tail` reported exit 0
  because `tail` was the last command.
- Fix: batches bounded by count (64) and by padded tokens (8,192 = count x longest),
  in (token length, chunk id) order, still deterministic for resume. `set -o pipefail`
  and an explicit `exit=$?` line in every long-running command.
- Lesson: memory per batch is not "batch size"; for transformers it grows with
  batch x length^2. And check the result in the database, not the exit code of a pipe.

### 2026-12-06: ranx breaks score ties its own way
- Milestone: M2
- What happened: with `{"d9": 1.0, "d1": 1.0}` and d1 relevant, ranx 0.3.21 gives
  MRR 0.5; the SQL tie rule (chunk id ascending) puts d1 first, MRR 1.0. Postgres FTS
  (`ts_rank_cd`) produces many ties, so raw scores would make the cross-check fail for
  reasons unrelated to the metric code.
- Fix: the ranking is decided once in SQL; ranx gets scores derived from the final rank
  (depth - position), strictly decreasing (ADR-034). A test documents the raw-score
  behavior.
- Lesson: "same metric" is not "same input". Two implementations agree only if they see
  the same ranking, so fix the ranking before computing anything.

### 2026-12-06: small breakages while building M2
- pgvector-python 0.5 loads `vector` columns as `Vector` objects, not numpy arrays
  (`TypeError: float() argument must be ... not 'Vector'` in the hash). One helper,
  `as_array`, converts at the boundary.
- ranx imports `ir_datasets`, which creates `~/.ir_datasets` at import time; in the
  read-only container (no home directory) that was `PermissionError: '/home/app'`.
  `IR_DATASETS_HOME` and `MPLCONFIGDIR` point to `/tmp` in the ml-cli image and CI.
- The static SQL guard (`test_sql_safety.py`) only knew module-level constants, so
  `ann.py`, which imports SQL constants from `runner.py`, was flagged. The guard now
  resolves `from rag_eval_ml.x import NAME_SQL` to the source assignment (same rule:
  plain string literal, named parameters only) instead of being weakened.
- pip-licenses compares whole license strings: numpy's
  `BSD-3-Clause AND 0BSD AND MIT AND Zlib AND CC0-1.0`, protobuf's
  `3-Clause BSD License` and three more needed exact allowlist entries.
- pip-audit cannot audit `torch==2.15.0+cpu` (not on PyPI); it says so and continues.
  Known gap for the ml-cli image only (never deployed).
