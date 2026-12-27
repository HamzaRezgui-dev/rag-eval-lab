# RAG Evaluation Lab

Retrieval-augmented question answering over HotpotQA, with an evaluation lab that
measures how well each retrieval configuration finds the evidence a multi-hop question
needs. Everything is open source and runs on a CPU-only box with local open-weight
models (later milestones). Design: [`docs/plan.md`](docs/plan.md),
[`docs/system-design.md`](docs/system-design.md),
[`docs/threat-model.md`](docs/threat-model.md).

**Status: milestone 3 of 6, retrieval side done.** ml-serve serves `fts`, `dense` and
`hybrid`; the api, the search page and the eval dashboard follow in M3, generation in M4.

![Search for a HotpotQA question with the gold paragraph highlighted](docs/img/m1-search.png)

## What M1 does

- Loads a committed, deterministic 100-question subset of the HotpotQA distractor
  validation split (80 bridge, 20 comparison; 992 deduplicated paragraphs).
- Searches it with Postgres full-text search, labeled honestly as "lexical, BM25-like but
  not BM25" (ADR-008). The query ORs the question's lexemes (see
  [lessons](docs/lessons.md): with AND semantics 95 of 100 questions return nothing).
- Shows the ranked paragraphs. For a dataset question, gold supporting paragraphs and
  gold sentences are highlighted, and gold paragraphs missing from the top k are named.

## What M2 adds: dense retrieval and measured runs

First results on `dev2000` (2,000 questions: 1,598 bridge, 402 comparison; a pool of
19,327 deduplicated paragraphs), from stored runs at code version `47c064b`, re-run at `ca838b9` in a fresh database
(FTS and exact rows identical; HNSW rows move a little with each index build, within the
per-group tolerance below), dev machine
(AMD Ryzen 7 7700, 16 threads). Full tables: [`eval/reports/dev2000/summary.md`](eval/reports/dev2000/summary.md).

| config (overall) | recall@5 | recall@10 | hit@5 | both_hit@5 | both_hit@10 | MRR@100 | nDCG@10 |
|---|---|---|---|---|---|---|---|
| fts (Postgres FTS, OR query) | 0.180 | 0.282 | 0.316 | 0.044 | 0.098 | 0.213 | 0.181 |
| dense:bge, exact | 0.810 | 0.863 | 0.974 | 0.647 | 0.738 | 0.925 | 0.823 |
| dense:bge, HNSW ef_search 200 | 0.806 | 0.858 | 0.971 | 0.641 | 0.731 | 0.921 | 0.819 |
| dense:granite, exact (offline only) | 0.808 | 0.874 | 0.979 | 0.637 | 0.756 | 0.927 | 0.825 |

The interesting column is both_hit: a multi-hop answer needs both gold paragraphs. Dense
retrieval finds at least one gold paragraph in the top 5 for 97% of questions but both
for only 65%, and the gap is all in bridge questions (both_hit@5 bridge 0.561, comparison
0.985 for bge): the second hop is usually not similar to the question. That is the M6
problem. Postgres FTS is much weaker here than on the 992-paragraph `ci` subset
(hit@10 0.47 vs 0.89): with no IDF, a 20x larger pool drowns rare names in common words.

How every number is kept honest:
- Metrics are computed twice, by an own module and by ranx; every run fails if they differ
  by more than 1e-9 (all twelve dev2000 runs: max difference 0.0). A recorded run is
  replayed in CI.
- Each run stores config hash, code version, model revisions (commit SHAs and file
  sha256), host, corpus size and hash, embeddings hashes and a run key. Re-running a
  config gave identical metrics for every config. A rebuilt HNSW index is a new run key
  (the graph is random per build) and is checked per question group: a metric may move
  by at most max(3 questions, 1% of the group), 0.01 on dev2000. Observed: bge at most
  0.0012, granite at most 0.0050 (2 of 402 comparison questions, a 2x margin). Re-embedding into a fresh
  database reproduced the embeddings hashes bit for bit.
- bge runs on ONNX Runtime fp32 from the same file ml-serve will load; a CI test checks
  it against sentence-transformers (min cosine 0.99999988 on fixture texts).

### Run the M2 batch path

```sh
# one-time downloads into the `models` volume, each checked against a pinned commit SHA
# and sha256 (no DB credentials here). `fetch` alone (= --what all) is about 1.45 GB: dataset
# Parquet 27 MB, bge 268 MB, granite 99 MB, generator tokenizer 7 MB, since M3 the
# reranker 602 MB and since M4 HHEM 439 MB plus flan-t5-base's config and tokenizer 3 MB.
# Serving only needs `--what bge`; the batch path below needs no reranker and no HHEM.
docker compose --profile tools run --rm fetch --what dataset bge granite gen-tokenizer
export CODE_VERSION=$(git describe --always --dirty --abbrev=40) CLI_UID=$(id -u) CLI_GID=$(id -g)
docker compose --profile tools build ml-cli
docker compose --profile tools run --rm --no-deps ml-cli ingest --subset dev2000
docker compose --profile tools run --rm --no-deps ml-cli embed --embedder bge --subset dev2000
docker compose --profile tools run --rm --no-deps ml-cli embed --embedder granite --subset dev2000
docker compose --profile tools run --rm --no-deps ml-cli eval ann --embedder bge --subset dev2000
for c in fts dense-bge-exact dense-bge-hnsw dense-granite-exact dense-granite-hnsw; do
  docker compose --profile tools run --rm --no-deps ml-cli eval retrieval --config $c --subset dev2000
done
docker compose --profile tools run --rm --no-deps ml-cli eval summary --subset dev2000
```

Reports land in `eval/reports/<subset>/` (raw JSON of every step of the 2026-12-06 run
included). Times on the dev machine: ingest 15 s, bge embedding 6 min, granite 11 min,
one eval run 30 s (HNSW) to 4.5 min (FTS); see `docs/lessons.md` for the spread.
`ml-cli` is a 3.1 GB torch image for the dev machine and CI only; it is never deployed.

## What M3 adds (retrieval side): live dense, hybrid, a reranker and a CI gate

- **ml-serve** loads the pinned bge ONNX model (the same file as the eval) and serves
  `dense` (HNSW, ef_search 200) and `hybrid` (RRF k 60 over the FTS and dense top 50).
  Their parameters are read from the evaluated config files, so the live ranking is the
  measured one. It serves an explicitly chosen corpus (`SERVE_SUBSET`) and is not ready
  until the model, the database and the corpus are.
  Measured with a 512 MB limit, no swap, one core: peak RSS 297 MiB; the container's
  cgroup peak of 474 MiB includes about 209 MiB of reclaimable page cache (the model file
  read for its sha256 check; anon memory 247 MiB); 0 OOM kills under burst load; dense p50 18 ms per query (embedding 12.5 ms), fts 100 ms, hybrid 120 ms
  ([`serve-memory.json`](eval/reports/dev2000/serve-memory.json)).
- **Hybrid is worse than dense here.** On all of dev2000, RRF over Postgres FTS and
  dense:bge gives both_hit@10 0.581 vs 0.731 for dense alone, MRR 0.682 vs 0.921: the
  lexical side is too weak (MRR 0.21) for equal-weight fusion (ADR-009 amendment). The
  recommended default live config is `dense`.
- **A cross-encoder reranker** (granite-embedding-reranker-english-r2, offline only) on the
  fused top 20 beats dense alone on a fixed 500-question dev2000 sample: both_hit@5 0.706
  vs 0.642, MRR 0.959 vs 0.929 (39 questions better, 7 worse at both_hit@5, sign test
  p = 1.8e-6). At k = 10 it is level (0.726 vs 0.714; 14 better, 8 worse, p = 0.29). It
  costs 4 to 5 s per question on 16 threads of the dev machine, so it is never live
  (ADR-027, ADR-039; [`sample500/summary.md`](eval/reports/dev2000/sample500/summary.md),
  per-question counts from `ml eval compare-runs` in
  [`paired-dense-hnsw-vs-rerank-n20.json`](eval/reports/dev2000/sample500/paired-dense-hnsw-vs-rerank-n20.json)).
- **CI regression gate**: `ml eval gate` ingests the committed `ci` fixture, runs fts,
  dense:bge and hybrid with exact search and fails if a gated metric drops by more than
  one question's worth in any question group (ADR-038). Deliberately dropping the title
  prefix or the bge query instruction makes it fail; the restored code passes
  ([`eval/reports/ci/`](eval/reports/ci/)). Both regressions fail by a small margin on
  this small subset (lessons.md).

```sh
# the bge files must be in the models volume for dense/hybrid
docker compose --profile tools run --rm fetch --what bge
# regression gate on the ci fixture (fresh database)
docker compose --profile tools run --rm --no-deps ml-cli eval gate --baseline /app/eval/baselines/ci.json
# rerank sweep on the fixed 500-question sample (reranker files, 602 MB: fetch --what reranker)
docker compose --profile tools run --rm --no-deps ml-cli eval retrieval --config hybrid-rerank-n20 --subset dev2000 --sample 500
```

## What M4 adds (Ask page): cited answers, streamed

![Ask: a dataset question answered with two cited passages and llama.cpp timings](e2e/screenshots/ask-answer.png)

The Ask tab (`/ask`) sends a free-text question or a picked HotpotQA question to
`POST /api/ask` and renders its server-sent events as they arrive: the retrieved
passages first, then a queue position if the single generation slot is busy, then the
answer token by token.

- **Citations** link to the passages in the list below the answer (they are focused and
  highlighted on click). Only ids of passages that were actually in the prompt become
  links; anything else shows as "unknown passage".
- **No answer is better than an unsupported one.** An answer without valid citations
  is shown as "Not supported by the shown passages", not as an answer; a free-text
  question below the relevance gate (ADR-044) gets "No confident answer" with the
  passages and no generation ([screenshot](e2e/screenshots/ask-low-relevance.png)).
- **Timings** come from the done event: prompt and generation tokens, time and tok/s are
  llama.cpp's own `timings` for the request; time to first token is the api's clock;
  retrieval is ml-serve's. A stage that did not run is left out, never shown as 0.
- **Every failure has its own plain wording**: one ask at a time per visitor (429
  `ask_in_progress`), rate and daily limits, the daily budget, Ask not enabled (503
  `ask_disabled`, e.g. no `LLM_API_KEY`), retrieval down, timeouts, a cut-off or
  invalid model output. The UI never shows the api's message or model text in an error.
- **When the daily generation budget is used up**, a dataset question from the gen200
  eval run (asked with dense, k 3) shows the answer the same model gave it in that
  stored run, labeled "Stored answer", next to the passages retrieved now. This only
  happens when retrieval returns exactly the passages the answer was generated from;
  nothing is generated (ADR-048). Free text gets the "budget used up" text.
- **Cancel** aborts the fetch; the web proxy forwards the disconnect and the api frees
  the llama-server slot.
- **Text only.** Model output and passages render as React text nodes (`white-space:
  pre-wrap`): no HTML, no markdown, no autolinked URLs. Unit tests feed `<script>`,
  `<img onerror>`, `javascript:` links, markdown and HTML entities through the answer,
  the gold answer, passage titles and passage text and check they come out as literal
  text.
- **Prompt injection succeeds sometimes.** The page says so: answers come from a small
  local model, can be wrong, and a crafted question can steer what it says, in up to 200
  characters shown only to the person who asked (threat model section 6.3).

## What M4 adds (eval side): answer quality on gen200

Measured on the dev machine (AMD Ryzen 7 7700) with the llm under the VPS limits
(cpuset 1-3, `-t 3`, 3 GB, no swap), through the demo's own pipeline (`/internal/answer`:
same retrieval, prompt, token budget, JSON schema and generation slot as `/api/ask`).
gen200 = 200 dev2000 questions (160 bridge, 40 comparison), chosen by a fixed seed with
the same stratified rule as the subsets (`eval/samples/gen200.txt`). Retrieval: live
`dense` (bge, HNSW). Full tables: [`gen200/summary.md`](eval/reports/dev2000/gen200/summary.md).

| run | n | EM | F1 | HHEM | citation precision | citation recall | gold in prompt | valid output | TTFT p50 |
|---|---|---|---|---|---|---|---|---|---|
| k_gen 3 | 200 | 0.415 | 0.532 | 0.679 | 0.861 | 0.547 | 0.775 | 200 / 200 | 4.7 s |
| k_gen 5 | 100 | 0.430 | 0.547 | 0.678 | 0.844 | 0.575 | 0.815 | 100 / 100 | 8.4 s |

- **k_gen 5 is not worth it.** It ran on a fixed 100-question subset of gen200 (a
  measured scope cut: the probe showed about 10 s per ask). On those same 100 questions it
  puts more gold paragraphs in the prompt (10 better, 0 worse, sign test p 0.002) but EM
  (0.450 vs 0.430) and F1 (0.538 vs 0.547) do not move beyond noise, and the first token
  takes almost twice as long. The default stays k_gen 3 (ADR-026).
- **The ceiling is retrieval.** Citation recall 0.547 against 0.775 of gold paragraphs in
  the prompt at all; bridge questions EM 0.362 vs 0.625 for comparison.
- **HHEM is a weak signal on short answers**: mean 0.698 for exact-match answers vs 0.664
  for wrong ones. It measures support by the cited passages, not correctness. It runs
  through our own loader with no remote code, checked against the upstream path to
  1.2e-7 (ADR-043).
- **Relevance gate** for free-text asks (ADR-044): dense 0.60 and fts 0.58, the lowest
  gen200 top-1 score rounded down, plus one step of slack. It stops 29 of 40 committed
  off-topic asks on dense, gates 4 of the 1,800 other dev2000 questions typed as free text,
  and gates none of the 200 gen200 questions. It is off for hybrid, whose rank-only RRF
  score stops none of them.

```sh
# dev2000 served (SERVE_SUBSET=dev2000, ingested and embedded), HHEM files fetched:
docker compose --profile tools run --rm fetch --what hhem flan-t5-base
export INTERNAL_TOKEN=$(openssl rand -hex 24)   # throwaway; enables /internal/answer
C="docker compose -f docker-compose.yml -f docker-compose.eval.yml"
$C --profile gen up -d --wait
$C --profile tools run --rm --no-deps ml-cli eval generation --subset dev2000 --config dense --k 3
$C --profile tools run --rm --no-deps ml-cli eval generation --subset dev2000 --config dense --k 5 --sample 100
$C --profile tools run --rm --no-deps ml-cli eval relevance --subset dev2000
$C --profile tools run --rm --no-deps ml-cli eval gen-summary --subset dev2000
```

`docker-compose.eval.yml` is the only place that turns on the api's internal route; the
main compose file never passes it (ADR-041). The generate phase appends each answer to
`raw-*.jsonl` and resumes after an interruption; `--phase score` re-scores without the llm.

## Architecture (M1)

```mermaid
flowchart LR
  browser(["Browser"]) -->|"HTTP :3000 (only published port)"| web
  subgraph edge["network: edge"]
    web["web: Next.js 16<br/>UI + allowlisted /api proxy<br/>nonce CSP"]
  end
  subgraph backend["network: backend (internal, no internet)"]
    api["api: NestJS 11<br/>validation, rate limits<br/>role api_ro"]
    ml["ml: FastAPI<br/>POST /retrieve (fts)<br/>role ml_ro, 1 thread, cpuset 0"]
    db[("db: Postgres 17 + pgvector<br/>GIN on tsvector")]
    migrate["migrate (one-shot)<br/>dbmate, role rag_owner"]
    ops["ops (one-shot)<br/>ingest, role ops"]
  end
  web -->|"X-Client-IP, X-Request-Id"| api
  api -->|"POST /retrieve"| ml
  api -->|"read-only SQL"| db
  ml -->|"or_tsquery() + ts_rank_cd"| db
  migrate --> db
  ops -->|"COPY"| db
```

## Run it locally

Requirements: Docker Engine 24 or later with Compose v2. Nothing else; no account, no API
key, no network beyond pulling images and packages.

```sh
cp .env.example .env            # placeholder credentials, one per service
docker compose up --build -d --wait
docker compose run --rm --no-deps ops ingest --subset ci   # stack already up and migrated
open http://localhost:3000      # or: xdg-open / start
```

Click "Random HotpotQA question", or open a known question:
<http://localhost:3000/search?qid=5adde3a45542997545bbbdc2>.

Health of every service (also `make health`):

```sh
curl -fsS http://localhost:3000/healthz          # web liveness
curl -fsS http://localhost:3000/api/health       # api readiness, via the web proxy
docker compose exec -T ml python -c "import urllib.request as u; print(u.urlopen('http://127.0.0.1:8000/health').read().decode())"
docker compose exec -T db pg_isready -U postgres -d rag
```

Ingest runs in the `ops` one-shot, not in the serving `ml` container: the serving
processes hold read-only database roles only (ADR-015 amended, threat model DB-1).

Role passwords are set once, when the database volume is first initialized. Changing
them in `.env` later does not change the roles; `make down` (which deletes the volume)
followed by `make up ingest` re-initializes everything with the new values.

CPU pinning: `ml` is pinned to core 0 like on the VPS. Set `ML_CPUSET` in `.env` to any
core list valid on your machine (for example `0-3`).

Ask (M4, answer generation) runs in the `gen` profile. It needs two settings in `.env`
that `.env.example` does not list yet; add them by hand:

```sh
SERVE_SUBSET=ci                  # the corpus ml and api serve (ci, dev2000, ...)
LLM_API_KEY=<32+ random characters, e.g. from: openssl rand -hex 24>
docker compose --profile gen up -d --build --wait   # llm-init downloads the 2.1 GB GGUF once
```

Without `LLM_API_KEY` the llm container refuses to start and `/api/ask` answers 503.
`LLM_CPUSET` (default `1-3`) pins llm like on the VPS. On WSL with `docker.exe`, variables
exported in the shell reach Compose only if they are listed in `WSLENV`; otherwise Compose
silently uses the `.env` value or the default (for `SERVE_SUBSET`: unset; with several
corpora loaded, `/api/questions` then answers 422 `config_unavailable`):

```sh
export SERVE_SUBSET=dev2000 LLM_API_KEY=$(openssl rand -hex 24)
export WSLENV="${WSLENV:+$WSLENV:}SERVE_SUBSET:LLM_API_KEY"   # only needed for docker.exe
docker.exe compose --profile gen up -d --wait
```

The Linux `docker` CLI from Docker Desktop's WSL integration reads the shell
environment directly and needs no `WSLENV`.

## Tests

| Layer | What | Command |
|---|---|---|
| Python unit | dedup, gold mapping, subset determinism, normalization, lane, API, static SQL guard | `make test-ml` |
| Python integration | ingest + FTS against real Postgres, hostile FTS inputs, role negative tests; M2: embedding resume, hashes, HNSW plan, eval CLI on `ci` (synthetic embedder) | `make test-ml` |
| Python cli | own metrics == ranx (fixed, random, two recorded dev2000 runs); ONNX vs sentence-transformers parity | CI job `ml-cli` (or the ml-cli image) |
| NestJS unit | DTO validation, client-IP keying, ml client | `make test-api` |
| NestJS e2e | supertest, ml and db faked: validation, 413/422/429/503, forged headers | `make test-api` |
| NestJS integration | real app and repository SQL against Postgres as `api_ro` | `make up ingest test-api-int` |
| Web unit | proxy allowlist, traversal, forged X-Forwarded-For, CSRF checks; Ask: SSE parser split at every byte, every ask state on a fake stream, XSS fixtures as text | `make test-web` |
| Playwright | headers, gold highlighting, random question, XSS fixture rendered as text | `make up ingest e2e` |

CI (`.github/workflows/ci.yml`) runs the same commands, plus gitleaks, npm audit,
pip-audit, pip-licenses, Trivy (filesystem, licenses and images), actionlint, actions
pinned by SHA. The e2e job starts the full stack with the pinned bge files, ingests and
embeds the `ci` fixture, runs the api integration tests (a skipped test fails the step),
checks a dense search through web, then runs Playwright.

`.github/workflows/eval-gate.yml` runs the retrieval regression gate (`ml eval gate`, in
the ml-cli image, fresh database) on changes to apps/ml, db, the ci fixture, eval configs
or the baseline, and uploads its report. It is not a required check until it has been
calibrated on GitHub-hosted runners (ADR-038): Actions, "eval gate", "Run workflow" with
`repeats: 3` runs three gates in parallel on separate runners.

## Tech choices (M1)

| Choice | Why | Record |
|---|---|---|
| Postgres FTS with an OR query built in SQL | built in, no extra service; OR because AND matches almost nothing for real questions; lexemes come from Postgres, user text is only a bind parameter | ADR-008, `db/migrations` |
| Python owns retrieval, NestJS owns the public API | the eval measures exactly the code that serves live traffic | ADR-001 |
| dbmate one-shot + least-privilege roles | serving processes never hold DDL or write rights | ADR-015 |
| Next.js route-handler proxy | one public origin, allowlisted paths, no CORS | ADR-016 |
| Committed `ci` fixture at a pinned dataset revision | reproducible, CI never downloads data | ADR-017 |

## Data and licenses

Code: MIT ([LICENSE](LICENSE)). Data: HotpotQA (Yang et al., 2018), CC BY-SA 4.0, with
Wikipedia text (CC BY-SA); the fixture and its attribution are in
[`data/fixtures/ci/`](data/fixtures/ci/ATTRIBUTION.md). Every dependency is listed with its
license in [`docs/oss-bom.md`](docs/oss-bom.md).

This setting (a pool of merged validation paragraphs) is neither HotpotQA's official
distractor setting nor fullwiki; numbers here are not comparable with the leaderboards.

## Privacy

Questions travel in POST bodies, never in URLs (shareable links carry a HotpotQA id only).
The app stores no question text and no IP addresses. Logs hold method, path, status,
timings and a client hash with a salt that rotates daily.
