# rag-eval-lab: design and plan

- Status: Proposed (awaiting approval)
- Date: 2026-12-05
- Author: architect agent
- Deploy target: Coolify, `rag-eval-lab.hamzabuilds.dev`
- Hardware (fact, fixed constraint, no upgrade ever; ADR-019): OVH VPS, 4 vCPU AMD
  EPYC-Milan (AVX2, no AVX-512), 7.7 GB RAM shared with Coolify and Traefik, ~5.5 GB
  available for this stack, no swap configured
- Revised by the system-designer on 2026-12-05: deep design in `docs/system-design.md`;
  changes to this file are listed in section 18

Note on file layout: the project-scaffold skill lists a separate `design.md`. For this
project the design (architecture, boundaries, data model, API, RAM budget) lives in this
file on purpose, so there is one document to review. It can be split later without
changes in content.

Every number in this document marked "est." is an estimate, not a measurement. Real
latency and memory figures are measured on the VPS in milestone 5 and recorded in
`docs/lessons.md` and the README. No benchmark number is invented here.

---

## 1. Goal

Build a retrieval-augmented question answering assistant over the HotpotQA corpus,
together with an evaluation lab that measures, with reproducible stored runs, how well
each retrieval configuration finds the evidence a multi-hop question needs. Retrieval
quality is the headline; generation quality is measured second on a fixed sample.

What Hamza can defend in an interview:
- Why a given retrieval config wins or loses, broken down by question type (bridge vs
  comparison), with per-question failure analysis.
- Metrics computed twice (ranx and an own implementation) and cross-checked in tests.
- A CI gate that fails when retrieval quality regresses.
- Honest latency numbers from CPU-only hardware, and the context-size trade-off they imply.

## 2. Scope and non-goals

In scope (committed):
- Corpus: HotpotQA `distractor` config, validation split (7,405 questions). Paragraphs of
  all questions are merged and deduplicated into one pool (~70k paragraphs, est.).
  Configurable deterministic subsets: `ci` (small, committed fixture), `dev2000`
  (2,000 questions), `full` (7,405).
- Retrieval configs, each a stored and reproducible run:
  1. `fts`: PostgreSQL full-text search (`ts_rank_cd`). Labeled honestly as "lexical,
     BM25-like but not BM25" (see ADR-008).
  2. `dense:<embedder>`: bge-small-en-v1.5 (primary) and granite-embedding-small-english-r2
     (comparison).
  3. `hybrid`: reciprocal rank fusion (RRF) of `fts` and `dense`.
  4. `hybrid_rerank`: `hybrid` candidates reranked by granite-embedding-reranker-english-r2.
  5. Later (milestone 6): one measured fix for multi-hop misses.
  Live configs on the VPS: `fts`, `dense:bge`, `hybrid`. `dense:granite` and
  `hybrid_rerank` are evaluated offline and shown in the Eval lab only, because they do
  not fit the 4 vCPU / 7.7 GB box (ADR-027).
- Retrieval metrics: recall@k, hit@k, both-hit@k, MRR, nDCG@10, overall and by type.
- Generation on a fixed sample of ~200 questions (`gen200`): HotpotQA official EM and
  token F1, HHEM-2.1-Open faithfulness, citation precision and recall against gold
  supporting paragraphs, and structured-output compliance rate.
- Live demo: ask a question (free text or picked from HotpotQA), see retrieved
  paragraphs (gold ones marked when the question comes from the dataset), and a streamed,
  cited answer with real timings. An eval dashboard with runs, comparisons and a
  per-question failure explorer.
- CI regression gate on retrieval metrics for the `ci` subset.

Non-goals:
- No fine-tuning or training of any model.
- No LLM-as-judge and no Ragas for headline numbers.
- No user accounts, no uploads of user documents, no multi-tenancy.
- No GPU path, no horizontal scaling, no Kubernetes. One container per service.
- No claim of comparability with HotpotQA leaderboards: the pool here (merged validation
  paragraphs) is neither the official `distractor` setting (10 paragraphs per question)
  nor `fullwiki` (all of Wikipedia). This is stated in the README.
- No running full-corpus eval jobs on the production VPS (see ADR-014).
- Prometheus and Grafana dashboards are not in committed scope. Structured logs and
  persisted timings are; the sre agent can add metrics later.

Optional stretch (recorded, NOT committed scope; only after milestone 6):
- Calibrate a synthetic question generator on HotpotQA (compare generated questions and
  their retrieval difficulty to the human-written ones), then apply it to Kubernetes docs
  (`kubernetes/website`, CC BY 4.0) with a small hand-checked set. Ingestion sits behind a
  corpus-adapter interface from milestone 1 so a second corpus is a plug-in.

## 3. User flow

1. Visitor opens `rag-eval-lab.hamzabuilds.dev`. The home page has two tabs: **Ask** and
   **Eval lab**. A footer carries the CC BY-SA 4.0 attribution (HotpotQA, Wikipedia).
2. **Ask**: the visitor types a question or clicks "random HotpotQA question" (filter by
   bridge or comparison). They choose a live retrieval config (default: the best live
   config by stored metrics; offline-only configs are shown greyed out with "evaluated
   offline, too expensive for this CPU") and press Ask.
3. The UI shows retrieved paragraphs as soon as retrieval returns (rank, score, title,
   text, license notice). For dataset questions, gold supporting paragraphs and sentences
   are highlighted and the gold answer is shown after the model answers.
4. The answer appears with numbered citations linked to paragraphs, plus timings:
   retrieval ms, time to first token, prompt tokens, prompt-processing tok/s,
   generation tok/s. If the generator is busy, the visitor sees a queue position or a
   clear "busy, try again in N s" message (503 with Retry-After, see ADR-021).
5. **Eval lab**: a table of stored runs (config, subset, corpus size, metrics, date,
   git SHA). Selecting two runs shows a side-by-side comparison by question type.
   The failure explorer lists questions where a config missed one or both gold paragraphs,
   with the ranked list and where the gold paragraphs actually landed.

## 4. Architecture

```mermaid
flowchart LR
  browser(["Browser"]) -->|HTTPS| traefik["Traefik (Coolify)"]
  traefik --> web["web: Next.js<br/>UI + /api proxy"]
  web -->|"/api/* (internal network)"| api["api: NestJS<br/>public API, rate limit,<br/>prompt, generation, SSE"]
  api -->|"POST /retrieve"| ml["ml-serve: FastAPI (Python)<br/>bge query embedding (ONNX),<br/>FTS, dense, RRF"]
  api -->|"/v1/chat/completions (stream)"| llm["llm: llama.cpp server<br/>granite-4.0-micro Q4_K_M"]
  api -->|"read-only SQL"| pg[("PostgreSQL 17 + pgvector")]
  ml -->|"SQL: FTS + HNSW"| pg
  cli["ml-cli (torch image)<br/>ingest, embed, rerank, HHEM, eval<br/>dev machine / CI only"] -->|"release bundle (ADR-022)"| pg
  cli -->|"gen eval: POST /internal/answer (dev stack)"| api
  hf[("Hugging Face Hub<br/>download at CI build / first start")] -.->|"pinned revisions, baked"| ml
  hf -.->|"GGUF + sha256, llm-init one-shot"| llm
```

The full production diagram (one-shot services, versioned release schemas, GHCR) and the
failure paths are in `docs/system-design.md` section 2.

Request path for `/api/ask`:

```mermaid
sequenceDiagram
  participant B as Browser
  participant W as web (Next.js)
  participant A as api (NestJS)
  participant M as ml (FastAPI)
  participant L as llm (llama.cpp)
  B->>W: POST /api/ask {question, config}
  W->>A: proxy (adds X-Forwarded-For)
  A->>A: validate, rate limit (429), admission (503 + Retry-After), reserve queue ticket
  A->>M: POST /retrieve {query, config, k}
  M-->>A: ranked chunks + gold flags + stage timings
  A-->>B: SSE event "retrieval"
  A-->>B: SSE "queued" {position, etaS} + heartbeats until the slot is free
  A->>L: chat completion, json_schema, stream
  L-->>A: tokens + timings
  A-->>B: SSE "token" ... then "done" {answer, citations, timings}
```

Services (one container each, all with `/health`, config via env vars):

| Service | Image base | Public | Persistent volume | Notes |
|---|---|---|---|---|
| `web` | Node 24 LTS, Next.js standalone | yes (only public service) | none | Proxies `/api/*` to `api`, streams SSE through |
| `api` | Node 24 LTS, NestJS | no domain | none | Stateless; in-memory rate limit and generation queue (single instance) |
| `ml-serve` | Python 3.12 slim, ONNX Runtime, no torch | no domain | none (bge ONNX baked into image) | Query embedding and retrieval; read-only DB role; also ships `ml bundle import` (ADR-027, ADR-025) |
| `llm` | `ghcr.io/ggml-org/llama.cpp:server-<pinned build>` | no domain | `models` (GGUF) | `llm-init` one-shot downloads GGUF at pinned commit, verifies sha256; `-np 1 -c 1536 --no-mmap`, cpuset 1-3 |
| `db` | `pgvector/pgvector:<pinned>-pg17` | no domain | `pgdata` | Compose service, not a Coolify DB resource (ADR-024); small config, `shm_size` |

Not deployed: `ml-cli` (torch, sentence-transformers, ranx, HHEM), used on the dev machine
and in CI. One-shot services in production: `migrate` (dbmate), `llm-init`, `ops` (bundle
import, run manually). Images are built in GitHub Actions and pulled from GHCR (ADR-023).

Coolify note (from hosting facts): Coolify auto-assigns random domains to new resources;
the domains of `api`, `ml`, `llm` and `db` must be removed at deploy.

## 5. Service responsibilities and boundaries

| Concern | Owner | Why |
|---|---|---|
| Ingestion (download, parse, dedup, gold mapping, chunk rows) | `ml` CLI | Python has the data tooling; the corpus adapter lives here. Batch job, not a request path. |
| Document embedding (ingest time) | `ml` CLI | Same model code as query time. |
| Query embedding (request time) | `ml-serve` | Must be byte-identical to ingest-time preprocessing (query prefix, normalization, truncation). One implementation, no train/serve skew: bge runs on the same ONNX fp32 model at ingest and query time. See ADR-002 (amended), ADR-027. |
| Retrieval (FTS, dense, RRF; rerank offline only) | `ml-serve` (live), `ml-cli` (eval, same `retrieval` module) | The eval measures exactly the code that serves live traffic: the eval CLI imports the same `retrieval` module in-process. See ADR-001. |
| Prompt building, generation, citation parsing, SSE | `api` | Public request orchestration, streaming and backpressure belong in the gateway; the prompt template is versioned here. |
| Generation eval (EM, F1, HHEM, citations) | `ml` CLI, calling `api` `/internal/answer` | Calls the real end-to-end path so the measured pipeline is the deployed one. HHEM is Python-only (custom model code). |
| Retrieval eval (metrics, runs) | `ml` CLI | Metrics in Python with ranx and pytest. |
| Rate limiting, input validation, concurrency cap | `api` | Single public entry point behind `web`. |
| Reading runs, questions for the UI | `api` (read-only DB role) | Plain parameterized SQL; no write access needed except an optional timing log. |
| Schema migrations | one-shot `migrate` service (dbmate, plain SQL files in `db/migrations/`) | One owner for the schema; serving processes hold no DDL rights. See ADR-015 (amended). |
| Shipping corpus, vectors and runs to prod | `ml-cli` export, `ml bundle import` via the `ops` one-shot | Versioned schema per release, zero-downtime activation. See ADR-022. |
| UI | `web` | Only public origin; no CORS. |

Boundary rule: `api` never talks to models other than the generator, and never computes
retrieval. `ml` never generates text in the request path. Each stage has one
implementation, used by both the live demo and the eval.

## 6. Corpus adapter interface

```
class CorpusAdapter(Protocol):
    name: str                       # "hotpotqa-distractor-validation"
    license: LicenseInfo            # SPDX id, attribution text, source URL
    def documents(self) -> Iterator[SourceDocument]: ...   # title, url, text, metadata
    def chunk(self, doc: SourceDocument) -> list[Chunk]: ...
    def questions(self) -> Iterator[LabeledQuestion]: ...  # optional: text, answer, type, gold chunk refs
```

- `HotpotQAAdapter`: one document per deduplicated paragraph, one chunk per document
  (whole paragraph, title-prefixed; see ADR-007). Gold labels resolved per question from
  its own 10 context paragraphs (title + sentence ids), mapped to the deduplicated chunk.
- Dedup key: `(title, sha256(normalized paragraph text))`. If one title appears with two
  different texts, both are kept and counted; the count is logged in the ingest report.
- Subsets are deterministic: questions ordered by `sha256(seed + question_id)`,
  stratified by type, first N taken. The corpus of a subset is the union of its
  questions' paragraphs. Corpus size is stored with every run, because metrics depend on it.
- A future `KubernetesDocsAdapter` (stretch) would split Markdown pages into
  heading-based chunks and have no gold questions (or a small hand-checked set).

## 7. Data model (PostgreSQL 17 + pgvector)

```
corpus(id serial pk, name text unique, adapter text, source_url text, license_spdx text,
       attribution text, dataset_revision text, subset text, n_documents int,
       n_chunks int, created_at timestamptz)

document(id bigserial pk, corpus_id int fk, external_ref text, title text, url text,
         content_hash text, metadata jsonb, unique(corpus_id, external_ref))

chunk(id bigserial pk, corpus_id int fk, document_id bigint fk, ordinal int,
      title text, text text, sentences jsonb,        -- sentence list, for gold highlighting
      n_tokens_embedder int,                         -- measured at ingest
      tsv tsvector generated always as (to_tsvector('english', title || ' ' || text)) stored)
  index: GIN(tsv)

embedder(id text pk,               -- "bge-small-en-v1.5", "granite-embedding-small-english-r2"
         hf_repo text, hf_revision text, dims int, query_prefix text,
         doc_prefix text, normalize bool, max_tokens int)

chunk_embedding(chunk_id bigint fk, embedder_id text fk, embedding vector(384),
                primary key (chunk_id, embedder_id))
  partial HNSW index per embedder:
    create index ... on chunk_embedding using hnsw (embedding vector_cosine_ops)
      with (m = 16, ef_construction = 64) where embedder_id = '<id>';
  query time: set hnsw.ef_search (default 40; tuned in M2 by measuring ANN recall
  against exact search on dev2000, candidate values 40/100/200)
  M2 result: ef_search 200 (overlap@10 0.9956 bge / 0.9968 granite; ADR-035)

question(id bigserial pk, corpus_id int fk, external_id text unique,  -- HotpotQA _id
         text text, answer text, qtype text check (qtype in ('bridge','comparison')),
         level text, subsets text[])          -- {'ci','dev2000','gen200','full'}

question_gold(question_id bigint fk, chunk_id bigint fk, supporting_sent_ids int[],
              primary key (question_id, chunk_id))

eval_run(id uuid pk, created_at timestamptz, kind text check (kind in ('retrieval','generation')),
         config jsonb,           -- retriever, embedder, k list, rrf_k, candidates, rerank_top_n, ef_search, k_gen, prompt_version
         config_hash text,       -- sha256 of canonical config JSON
         corpus_id int fk, subset text, n_questions int,
         code_version text,      -- git SHA
         model_revisions jsonb,  -- every HF revision + GGUF sha256 involved
         host jsonb,             -- cpu model, threads, RAM; marks "dev machine" vs "vps" vs "ci"
         metrics jsonb,          -- {"overall": {...}, "bridge": {...}, "comparison": {...}}
         status text, duration_ms bigint, notes text)

eval_result(run_id uuid fk, question_id bigint fk,
            ranked_chunk_ids bigint[], scores real[],   -- top 20 kept
            gold_ranks int[],                           -- where gold landed (null if > depth)
            metrics jsonb,                              -- per-question values
            answer text, citations int[], em real, f1 real, hhem real,   -- generation runs only
            timings jsonb,                              -- retrieval_ms, ttft_ms, prompt_n, pp_tok_s, tg_tok_s
            primary key (run_id, question_id))

request_timing(id bigserial pk, created_at timestamptz, config text, k int,
               timings jsonb, status text)              -- no question text by default (see open questions)
```

Size estimates (est., full corpus): 70k chunks x 384 floats x 4 bytes ≈ 108 MB of raw
vectors per embedder; HNSW index on top of that (pgvector HNSW is typically larger than
the raw vectors; exact size measured in M2). Chunk text est. tens of MB.

Notes:
- Only one corpus is expected per database (dev DB: `dev2000`, CI DB: `ci`, prod:
  `dev2000` in the first release, `full` in the second; ADR-050 amendment).
  The schema allows several; if several share a DB, vector queries filter by corpus and
  use pgvector 0.8 iterative index scans (`hnsw.iterative_scan`).
- `halfvec` would halve vector memory; not used initially, listed under "revisit" in ADR-005.
- Schema additions from the system design (details in `system-design.md` 5.2):
  `corpus.corpus_hash` and `corpus.status`; `chunk.uid` (stable content key) and
  `chunk.n_tokens_gen` (generator tokenizer; `n_tokens_embedder` cannot size LLM prompts);
  `embedder.runtime` and `embedder.artifact_sha256`; new table `embedding_set` with
  `embeddings_hash`; new table `question_embedding`; `eval_run.corpus_hash`,
  `embedding_set_ids`, `search_mode`, `run_key`. In production the corpus tables live in a
  versioned schema `rag_rN` and only bge vectors are shipped; `request_timing` lives in
  `public` (ADR-022). Estimated sizes and the HNSW size estimate are in `system-design.md` 1.4.

## 8. API contracts

Public, served by `api` and reached through `web` at `/api/*`. JSON, validated with
class-validator DTOs; unknown fields rejected. OpenAPI generated by `@nestjs/swagger`
and used for the contract test.

| Method and path | Request | Response |
|---|---|---|
| `GET /health` | | `{status:"ok", deps:{db, ml, llm}}` (200 only if db reachable; ml/llm reported, not fatal) |
| `POST /api/search` | `{question: string(3..300), config: "fts"\|"dense"\|"hybrid", k?: 1..20}` (live configs only; `hybrid_rerank` and `dense:granite` return 422 `config_offline_only`) | `{results:[{chunkId, rank, score, title, text, sentences, gold?: {isGold, sentIds}}], timingsMs:{embed, fts, dense, fuse, total}, license}`; 503 + Retry-After when the ml lane is full |
| `POST /api/ask` | `{question, config, k?: 1..5, questionId?}` | Before the stream: 429 + Retry-After (per-IP rate limit or an ask already in flight from this IP), 503 + Retry-After (capacity). Then `text/event-stream`: `accepted`, `retrieval` {results}, `queued` {position, etaS}, `token` {delta}, `done` {answer, citations:[chunkId], gold?: {answer}, timings:{retrievalMs, queueMs, ttftMs, promptTokens, promptTokS, genTokens, genTokS}}, `error` {code: retrieval_unavailable\|generator_unavailable\|queue_timeout\|truncated\|invalid_output, message}, heartbeat comments every 10 s. See ADR-021 |
| `GET /api/questions` | `?type=bridge\|comparison&subset=&random=true&page=` | `{items:[{id, text, type}], page, total}` |
| `GET /api/questions/:id` | | `{id, text, type, answer, gold:[{chunkId, title, sentIds}]}` |
| `GET /api/runs` | `?kind=&subset=&page=&pageSize=` (pageSize <= 50) | `{items:[{id, kind, configName, config, configHash, searchMode, subset, corpusSize, corpusHash, nQuestions, liveAvailable, metrics, codeVersion, host, createdAt, durationMs}], page, pageSize, total}` |
| `GET /api/runs/latest` | `?subset=` | `{items:[...]}`: newest complete retrieval run per config (M3) |
| `GET /api/runs/:id` | | run with metrics by type, plus modelRevisions, embeddingsHashes, runKey |
| `GET /api/runs/:id/results` | `?type=&missed=one\|both&k=1..20&page=&pageSize=` | `{runId, k, items:[{questionId, question, type, answer, gold:[{chunkId, title, rank}], ranked:[{rank, chunkId, score, title, isGold}], nFound, metrics, timings}], page, pageSize, total, summary, license}` |
| `GET /api/runs/compare` | `?ids=a,b` (exactly two UUIDs) | `{a, b, sameCorpus, rows:[{group, metric, a, b, delta}]}` (delta = b - a) |

Internal only (not proxied by `web`):
- `api` `POST /internal/answer`: non-streaming version of `/api/ask` for generation eval.
  Requires `Authorization: Bearer ${INTERNAL_TOKEN}` (defense in depth; the route is
  also not proxied by `web`).
- `ml` `GET /health`: `{status, modelsLoaded:[...], db}`.
- `ml` `POST /retrieve`: `{query, config, k, questionId?, rerankTopN?}` (M3 review: no
  `candidates` override, served = evaluated, ADR-037) returns ranked
  chunks and per-stage timings. Bound to the internal network only.

Generator output contract: llama.cpp `response_format` with a JSON schema
`{"answer": string (maxLength 200), "citations": [integer 1..k] (maxItems 4)}`,
temperature 0, fixed seed, `max_tokens` capped (initial 128, to tune). See ADR-012.

## 9. Evaluation design

Retrieval metrics (binary relevance; relevant = gold supporting paragraph; HotpotQA has 2
per question):
- `hit@k`: at least one gold paragraph in top k.
- `both_hit@k`: both gold paragraphs in top k (the multi-hop requirement).
- `recall@k`: fraction of gold paragraphs in top k.
- `MRR`: reciprocal rank of the first gold paragraph (cutoff 100 or retrieval depth).
- `nDCG@10`: binary gains.
- k in {2, 5, 10, 20}. All reported overall and for bridge and comparison separately.
- Ties broken by chunk id ascending, in both implementations, so ranx and the own code
  see the same ranking.
- Computed by ranx and by an own module (`ml/eval/metrics.py`); pytest asserts equality
  (to 1e-9) on hand-built fixed cases and on a recorded real run. `both_hit@k` is own-only
  and has hand-computed test cases.
- ANN check: for each dense config, recall of HNSW top-k vs exact search top-k on dev2000,
  reported with the `ef_search` used.

Generation metrics (on `gen200`, fixed list committed to repo):
- EM and token F1 using the HotpotQA official normalization (port with tests from the
  official script's examples).
- HHEM-2.1-Open score with premise = the cited paragraphs (or all k context paragraphs if
  none cited; both variants recorded), hypothesis = the answer. Known caveat: HHEM is
  designed for statement-like hypotheses; for short spans like "yes" it is weak (open
  question 7).
- Citation precision = cited paragraphs that are gold / cited; citation recall = gold
  paragraphs cited / 2. Structured-output compliance rate (valid JSON, citations in range).
- Every generation run also stores timings per question, labeled with the host.

Context-size trade-off: on CPU, prompt processing dominates latency, and prompt length
grows with k and paragraph length. The generation eval runs at k_gen in {3, 5} (est.
candidates) to show quality vs latency; `n_tokens` per chunk is stored at ingest so prompt
size is known before measuring.

CI regression gate:
- `ci` subset: a small committed fixture (e.g. 100 questions and their paragraphs, CC
  BY-SA 4.0 notice in the folder), so CI does not depend on dataset download.
- Gate runs `fts`, `dense:bge`, `hybrid` (and `hybrid_rerank` if CI time allows, else in a
  nightly or manual workflow) with exact vector search (no HNSW) for determinism.
- Fails if any gated metric (both_hit@5, recall@10, MRR, nDCG@10, by type) drops more
  than a tolerance below `eval/baselines/ci.json`. Initial tolerance 0.01 absolute is an
  assumption, calibrated by running the gate several times across runners in M3.
- Baseline updates are explicit commits (`eval: update baseline`), with the diff shown
  in the PR.

## 10. RAM and CPU budget (VPS: 4 vCPU, 7.7 GB, no swap; fixed, ADR-019)

Facts (from `free -m` with Coolify running): total 7,757 MB, used 1,906 MB, available
5,851 MB, swap 0. Working budget for this stack: ~5.5 GB. The original 12 GB budget is
kept at the end of this section for the record: its total (est. 6.2 to 9.1 GB) does NOT fit.

All values below are estimates, replaced by measurements (`free -m`, `docker stats`,
llama-server startup log) in M4 (dev, with the same limits) and M5 (VPS).

| Container | `mem_limit` | Expected steady RSS (est.) | Basis |
|---|---|---|---|
| `llm` granite-4.0-micro Q4_K_M, `-c 1536`, `-np 1`, `--no-mmap`, host prompt cache off | 3.0 GB | 2.45 to 2.75 GB | weights ~2.1 GB + KV est. 0.1 to 0.25 GB + compute buffers est. 0.1 to 0.3 GB |
| `ml-serve` FastAPI + ONNX Runtime + bge-small fp32 (no torch, no reranker) | 512 MB | 0.2 to 0.35 GB | ADR-027 |
| `db` shared_buffers 192 MB, `jit` off, no parallel workers | 768 MB | 0.35 to 0.6 GB | hot set (bge HNSW + GIN + returned rows) est. 250 to 450 MB |
| `api` NestJS, V8 heap cap 128 MB | 256 MB | 0.1 to 0.18 GB | |
| `web` Next.js standalone, V8 heap cap 128 MB | 256 MB | 0.1 to 0.18 GB | |
| **Sum** | **4.75 GB** | **3.2 to 4.05 GB** | |
| Headroom vs ~5.5 GB | ~0.75 GB of limits | est. 1.45 to 2.3 GB of real use | deploy helpers, kernel |

Never on the VPS: torch, the granite reranker, granite-embedding-small-r2, HHEM, corpus
embedding, eval runs, image builds.

CPU (4 cores): `llm` pinned to cores 1-3 with `-t 3 -tb 3`; `ml-serve` 1 thread on core 0;
`db`, `api`, `web` unpinned (mostly on core 0 in practice); Postgres parallel workers off.
Every runtime gets an explicit thread count because containers see all host cores. M5
compares this with unpinned `-tb 4` under load. Details: `system-design.md` section 3.

Consequences:
- The full live demo (3B generation + fts/dense/hybrid search + Eval lab) fits with
  modest headroom, provided the changes above are made (ADR-020, ADR-026, ADR-027).
- `hybrid_rerank` and `dense:granite` are offline-only configs (Eval lab only).
- If measurements break the budget or the latency target, the generator switches to a
  smaller Apache-2.0 model by the rule in ADR-028.
- Images are built in GitHub Actions and pulled from GHCR (ADR-023): a build on this box
  would risk OOM-killing the live stack.
- A 2 GB swapfile with `vm.swappiness=10` is a required pre-deploy step (decided
  2026-12-05; Hamza runs it on the VPS before M5). It is a safety net for spikes, not
  capacity; llm and db never swap either way.
- Another memory-hungry project cannot run on this VPS at the same time (open question 12).

Superseded original budget (12 GB assumption), kept for the record:

| Component | Estimate | Basis |
|---|---|---|
| OS, Docker, Coolify stack, Traefik | 1.5 to 2.5 GB (est.); measured since: ~1.9 GB used | assumption at the time |
| `llm`: GGUF weights (mmap) | ~2.1 GB | file size of Q4_K_M |
| `llm`: KV cache + compute buffers, ctx 4096, 1 slot | 0.3 to 0.8 GB (est.) | depends on layer/head config; llama.cpp prints exact value at startup |
| `ml` live: Python, torch CPU, FastAPI | 0.4 to 0.8 GB (est.) | typical runtime overhead |
| `ml` live: bge-small-en-v1.5 (~33M params, fp32) | ~0.15 GB (est.) | params x 4 bytes |
| `ml` live: granite reranker r2 (param count to verify, fp32) | ~0.6 GB + activations (est.) | params x 4 bytes |
| `db`: shared_buffers 512 MB + connections + cache of HNSW index | 0.8 to 1.5 GB (est.) | config choice; HNSW should stay in memory for fast queries |
| `api` NestJS | 0.15 to 0.3 GB (est.) | typical Node service |
| `web` Next.js standalone | 0.15 to 0.3 GB (est.) | typical Node service |
| **Total live** | **~6.2 to 9.1 GB (est.)** | |
| Headroom | ~2.9 to 5.8 GB (est.) | page cache, deploy builds, spikes |

Not loaded on the VPS by default (eval-only, run on dev machine or CI): granite-embedding-
small-english-r2 (~0.2 GB est.), HHEM-2.1-Open (flan-t5-base sized, ~0.5 to 1.2 GB est.).

Original consequences (resolved: images are built in CI, ADR-023; limits and threads are
set per container, ADR-020).

## 11. Security considerations

- No auth for the public demo (read-only data plus ask). No admin endpoints are public:
  ingest and eval are CLI only. `/internal/*` is not proxied and needs `INTERNAL_TOKEN`.
- Only `web` has a domain. `api`, `ml`, `llm`, `db` have no domain and no published ports
  in production.
- Input validation: question length 3 to 300 chars, enum configs, k bounds, request body
  limit (16 KB). Parameterized SQL only (`plainto_tsquery`/`websearch_to_tsquery` for FTS,
  never string-built queries).
- Rate limiting in `api` (`@nestjs/throttler`, in memory, single instance): e.g. 10
  asks/min/IP and 60 searches/min/IP (initial values, tune). Client IP from
  `X-Forwarded-For` as set by Traefik and forwarded by `web`; `api` trusts it because
  it is reachable only from `web` on the internal network. DNS is Cloudflare DNS-only, so
  there are no CF headers to consider.
- Generation concurrency: one slot (`--parallel 1`) and a bounded queue in `api` (3
  waiting, plus adaptive admission when the estimated wait exceeds 45 s): HTTP 503 with
  Retry-After before the stream. One ask in flight per IP (429). Hard timeouts on every
  hop, cancellation propagated to llama-server, prompt size capped by a token budget,
  `max_tokens` capped. See ADR-021 and `system-design.md` section 4.
- `ml-serve` uses a read-only DB role; DDL rights only in the `migrate` and `ops`
  one-shots (ADR-015 amended).
- Prompt injection: the corpus is static Wikipedia text and the model has no tools and no
  secrets in the prompt, so impact is limited to odd answers. Output is rendered as plain
  text (no HTML, no Markdown-to-HTML), so no XSS through model output or corpus text.
- Supply chain: `trust_remote_code` is required by HHEM. It is loaded only in the eval
  CLI, pinned to a specific HF commit hash, and reviewed once. All HF models and the
  dataset are pinned by revision; the GGUF by sha256. Images pinned by tag (digest at M5).
- Secrets: only `POSTGRES_PASSWORD`, two DB role passwords and `INTERNAL_TOKEN`; all via
  env, `.env.example` with placeholders. `api` uses a read-only DB role plus INSERT on
  `request_timing`.
- Privacy: Traefik access logs on the instance hold IPs and full URLs. Questions travel
  in POST bodies, not URLs, so they are not in Traefik logs. Question text is not stored
  by default (open question 3). README carries a short privacy note.
- Headers: CSP, HSTS, X-Content-Type-Options, Referrer-Policy, frame-ancestors none,
  set in Next.js. Non-root containers, minimal images, Trivy and gitleaks in CI.
- License compliance: every displayed chunk shows source title and CC BY-SA 4.0 notice;
  any redistributed data file (fixtures, dumps) carries the attribution.

The security agent should produce a threat model before milestone 4 (public generation
endpoint) and audit before milestone 5 (deploy).

## 12. Repository layout (project-scaffold)

```
rag-eval-lab/
  README.md  .gitignore  .editorconfig  .env.example  Makefile  docker-compose.yml
  .github/workflows/ci.yml  .github/workflows/eval-gate.yml
  apps/web/       Next.js (Dockerfile)
  apps/api/       NestJS (Dockerfile)
  apps/ml/        FastAPI + CLI (Dockerfile), src/rag_eval_ml/{adapters,retrieval,eval,api}
  apps/llm/       init script (GGUF download + sha256), README for flags
  db/migrations/  dbmate SQL files
  data/fixtures/  ci subset (CC BY-SA 4.0 notice + attribution)
  eval/baselines/ ci.json
  eval/samples/   gen200.txt (question ids)
  e2e/            Playwright
  docs/           plan.md decisions.md oss-bom.md lessons.md (later: deploy.md, case-study.md)
```

## 13. Milestones

Each milestone ends with a demo, green CI, updated `docs/decisions.md` if a choice
changed, and an entry in `docs/lessons.md` for anything that broke.

### M1: Walking skeleton, lexical search end to end (builder; devops for compose and CI)
Small on purpose: no model download needed.
- Compose with `db` (pgvector image), `ml`, `api`, `web`. dbmate migrations for
  `corpus`, `document`, `chunk`, `question`, `question_gold`.
- `HotpotQAAdapter` reading the committed `ci` fixture (dataset download comes in M2).
  `docker compose run --rm --no-deps ops ingest --subset ci` loads it (ingest runs in the `ops`
  container with write credentials, not in the serving `ml` container; ADR-029).
- `ml` `POST /retrieve` with `fts` only. `api` `POST /api/search` and `GET /api/questions`.
  `web` page: search box, "random question" button, ranked paragraphs with gold markers.
- `/health` on all services; CI: lint + unit + integration for each app.
- (system design) Migrations run by a one-shot `migrate` service, not by `ml`; read-only
  runtime roles. The compose file carries the memory limits, cpusets and thread settings
  from section 10 from the start, so local runs behave like the VPS. FTS uses an OR query
  built from the question's lexemes, not `websearch_to_tsquery`/`plainto_tsquery` (which
  require every term); compare both once and record the result in `lessons.md`.
Acceptance criteria:
- From a clean clone: `cp .env.example .env && docker compose up --build`, then
  `docker compose run --rm --no-deps ops ingest --subset ci`; `http://localhost:3000` shows search
  results; picking a dataset question shows gold paragraphs highlighted.
- `curl` on each `/health` returns 200.
- Works with no network except pulling images and packages.
Tests: pytest unit (dedup, gold mapping, subset determinism), pytest integration against
Postgres (ingest then FTS returns the gold paragraph for a known question), NestJS unit
(DTO validation) and e2e with supertest (ml mocked), one Playwright smoke test.

### M2: Dense retrieval and the metrics core (data-engineer)
- Dataset download at pinned revision; subsets `dev2000` and `full`; ingest report
  (counts, duplicate titles with differing text, token-length distribution, truncations).
- Embeddings for both embedders, `embedder` registry, partial HNSW indexes.
- Metrics module (own) + ranx, `eval_run`/`eval_result` tables, CLI
  `ml eval retrieval --config ... --subset ...` writing runs and a Markdown report.
- ANN-vs-exact check and `ef_search` choice.
- (system design) bge embeddings via ONNX Runtime fp32, the same model file `ml-serve`
  uses; granite via torch in `ml-cli`. Versioning fields from section 7 (`corpus_hash`,
  `embedding_set`, `question_embedding`, `run_key`, `n_tokens_gen`) are added now, because
  retrofitting them later is painful. Record table and index sizes and the HNSW build
  time at `maintenance_work_mem` 192 MB.
Acceptance criteria:
- Stored runs for `fts`, `dense:bge`, `dense:granite` on `dev2000`, each with config
  hash, code version, model revisions, host, corpus size, corpus hash and embeddings hash.
- CI parity test: ONNX bge embeddings vs sentence-transformers, cosine above 0.9999 on
  fixture texts.
- Re-running a config reproduces the same metrics (exact search: identical; HNSW: within
  a stated tolerance).
- pytest shows own metrics == ranx on fixed cases and on one recorded run.
Tests: metric unit tests with hand-computed values (including both_hit, ties, missing
gold), property-style tests (recall@k monotonic in k), integration test for the eval CLI
on the `ci` subset.

### M3: Hybrid, reranker, eval dashboard, CI gate (data-engineer; frontend-dev; backend-dev; devops for workflow)
- Live dense search first: `ml-serve` loads the pinned bge ONNX model (the M2
  `OnnxEmbedder`, same file as the eval) and serves `dense` on `/retrieve` (HNSW,
  ef_search per ADR-035); the api accepts `dense`; the search page enables "Dense
  (bge-small)". Check ml-serve memory against its 512 MB limit with the model loaded.
  Then `hybrid` (RRF over the live FTS and dense lists) the same way.
- RRF (k=60, candidates from each retriever: 50, initial values) and reranking of the
  top N (initial 20, chosen by measurement). Reranking runs in `ml-cli` only (offline);
  the dashboard marks `hybrid_rerank` as "evaluated offline" (ADR-027).
- `/api/runs*` endpoints; dashboard: runs table, compare view by type, failure explorer.
- `eval-gate.yml`: ingest fixture, run gated configs with exact search, compare to
  `eval/baselines/ci.json`.
- (from the M2 review) Retrieval in ml-serve picks the "active corpus" as
  `max(corpus.id)` (`retrieval/fts.py`). With dense search going live, select the
  corpus explicitly (by `corpus.status = 'ready'` and subset, or the release schema of
  ADR-022) for FTS, dense and hybrid alike, and test it with two corpora loaded.
Acceptance criteria:
- Runs for all four configs on `dev2000` (and `full` if run time on the dev machine is
  acceptable) visible in the dashboard with bridge/comparison breakdown.
- Deliberately degrading retrieval in a test branch (e.g. dropping the title prefix)
  makes the gate fail; restoring it makes it pass. Evidence linked in `lessons.md`.
Tests: RRF unit tests (fixed lists, known fused order), contract test of the UI client
against the OpenAPI spec, Playwright journeys "compare two runs" and "open a missed
question".

### M4: Generation with citations and real timings (backend-dev; data-engineer for gen eval; security threat model first)
- `llm` service: pinned llama.cpp server build, GGUF downloaded at a pinned commit with
  sha256 check into a volume (`llm-init` one-shot), `-c 1536 --parallel 1 --no-mmap`,
  host prompt cache off, `-t 3 -tb 3`, JSON-schema output (ADR-020, ADR-026).
- `/api/ask` SSE with admission control (ADR-021): per-IP rate limit and in-flight limit
  (429), capacity 503 with Retry-After, retrieval before the slot, `queued` events,
  heartbeats, timeouts per hop, circuit breaker, cancellation down to llama-server;
  `k` max 5, 768-token passage budget; `/internal/answer` (streams internally).
- Next.js proxy: route handler, `compress: false`, abort signal forwarded.
- Generation eval on `gen200`: EM, F1, HHEM, citation precision/recall, compliance, at
  k_gen 3 and 5; timings stored with host label "dev machine".
- First check of the generator rule in ADR-028 on the dev machine, with the VPS memory
  limits and `--cpuset-cpus` applied: peak RSS of `llm` and TTFT at k_gen 3. If the
  rule already fails here, pin the fallback GGUF and run `gen200` on both models.
Acceptance criteria:
- In the UI, a dataset question streams a cited answer; citations link to paragraphs; the
  timing panel shows values taken from llama.cpp's response timings, not computed guesses.
- A second concurrent ask gets a queue position; a second ask from the same IP gets 429;
  an ask beyond capacity gets 503 with Retry-After.
- Disconnecting during generation frees the llama-server slot (checked via `/slots`);
  observed behavior recorded in `lessons.md`.
- A stored generation run exists with all metrics; the README states the host used.
Tests: unit tests for prompt building, citation parsing and JSON validation (including
malformed model output), EM/F1 normalization tests from the official examples, NestJS e2e
with a fake llama.cpp server (deterministic stream), integration test of the SSE proxy
through `web` (no buffering), Playwright "ask and see citations" with the fake llm.

### M5: Deploy on Coolify and measure on the VPS (devops; sre; security audit; Hamza performs the deploy)
- Hardened Dockerfiles (non-root, pinned digests), `docs/deploy.md` (coolify-deploy
  skill), memory limits, internal services without domains.
- Images built in GitHub Actions and pulled from GHCR (ADR-023); `docker-compose.prod.yml`
  with image references only.
- `ml bundle export/import` with versioned schema and role `search_path` activation
  (ADR-022); round-trip test on the `ci` subset in CI; first import on the VPS with the
  ANN parity check; a restore drill timed once.
- Measurement script: TTFT, prompt tok/s, generation tok/s, retrieval ms per config, at
  k_gen 3 and 5, N repeated runs; RAM per container measured and compared with the budget.
- llama-bench sweep on the VPS (`-t 2,3`; pinned `-tb 3` vs unpinned `-tb 4`), the same
  ask test with and without a parallel search load, `vmstat` for steal and swap. Final
  decision on the generator (ADR-028) and on pinning (ADR-020).
Acceptance criteria:
- `https://rag-eval-lab.hamzabuilds.dev` valid TLS, `/health` 200, demo works.
- README and `lessons.md` contain measured VPS numbers with date, build, and settings;
  the RAM table in this file is updated with measured values.
- Security audit findings at high or critical are fixed or documented as accepted risk.
Tests: k6 smoke load test on `/api/search` (low rate, to respect the box), post-deploy
smoke script (health + one search + one ask).

### M6: Measured fix for multi-hop misses (data-engineer; backend-dev if live path changes; writer for case study)
- Use the failure explorer to characterize bridge misses (first hop found, second missed).
- Implement and measure one or two candidates:
  1. Iterative retrieval without an LLM: second query = question + titles (or entity
     sentences) of the top first-hop paragraphs, then fuse.
  2. LLM query decomposition with the live generator (costs one extra generation call,
     which on this CPU likely means seconds more per ask; measure before keeping it live).
- Keep a fix in the live path only if it improves both_hit@k on bridge questions beyond
  run-to-run noise, and report its latency cost measured on the VPS.
Acceptance criteria:
- Stored runs before/after on `dev2000` (and `full`), with a short write-up in the README
  and case study, including the negative result if neither helps.
Tests: unit tests for query rewriting, regression gate extended to the new config.

### M7: Live Wikipedia fallback when the corpus lacks the answer (security first; data-engineer; backend-dev; devops; frontend-dev; e2e-tester; sre; Hamza deploys)
Starts after M5 (deployed and measured on the VPS) and M6. Decision record: ADR-045
(Proposed); design delta: `system-design.md` section 15. Corrective-RAG pattern: when
measured signals say the corpus probably lacks the answer, the visitor can send the
question to the MediaWiki Action API of en.wikipedia.org (no key, CC BY-SA 4.0) and get
an answer cited to live, permalinked Wikipedia revisions. Free-text asks only; dataset
questions never fall back. Default mode **offer** (a button after the corpus answer);
**auto** only if M7.3 earns it and Hamza approves. Nothing below is measured yet; every
threshold comes from M7.3, not from this plan.

Trigger signals (all available on the live path today, no extra model call):
- `low_relevance`: free-text top-1 below the existing gate (dense 0.60, ADR-044 as
  amended 2026-12-12);
- `low_score`: dense top-1 below a fitted `T_pre` (at or above 0.60);
- `recency_cue`: a year >= 2018 or a word from a committed list ("today", "yesterday",
  "last night", "current", "currently", "latest", "now", "this week", "this year");
- `abstained`: the answer is "not in the passages" (measured 0.020 of gen200 at k_gen 3);
- `no_citations`: `citations` empty after validation.
Candidates measured and kept only if they help on the calibration split: the top-1 minus
top-2 dense score gap, and an fts top-1 threshold. HHEM is not a live signal (ADR-043).

- **M7.0 Threat model update and Hamza's answers (security; before any code).**
  Add a threat-model section "M7 additions" and extend section 13's checklist with:
  the new egress path and its fixed host (SSRF), indirect prompt injection through edited
  Wikipedia text, vandalism shown under the site's name, the question leaving the server
  (third-party disclosure, logs in the egress proxy), Wikipedia slowness or 429s holding
  asks, CC BY-SA attribution, the proxy image supply chain, and the record/replay mode
  that must never run in production. Hamza answers section 17 "M7" questions.
  Acceptance: the section and its "Proven by" column exist; open M7 questions answered
  or defaulted in writing.
- **M7.1 Datasets and baseline signals, no Wikipedia calls (data-engineer).**
  Three committed question sets, each built by a script from pinned inputs, never typed
  in by an agent:
  - `gen200` ("corpus has it", calibration) and `gen200b` (a seeded 200 of the other
    1,800 dev2000 questions; "corpus has it", held out);
  - `ooc-masked` ("corpus lacks it", simulated): a seeded 200 from the 5,405 HotpotQA
    validation questions outside dev2000 whose two gold titles are both absent from the
    dev2000 corpus (checked by script; overlap count reported), split 100 calibration /
    100 held out. Real dataset-style questions with gold answers, evaluated against the
    dev2000 corpus that does not contain their support;
  - `ooc-recent` ("corpus lacks it", real post-2017): source per Hamza's answer (default
    proposal: template questions from Wikidata facts dated 2018-01-01 or later, CC0,
    queried once on the dev machine, each row with QID, revision, query date and gold
    answer plus aliases; Hamza reviews a printed sample and may drop rows but not edit
    answers). Target about 100, all held out;
  - plus the existing 40 off-topic asks (`eval/samples/offtopic.txt`).
  Run retrieval (all sets) and a first-pass generation without fallback (`gen200b`,
  `ooc-masked`, `ooc-recent`, off-topic; gen200's stored run `64c592e0` is reused) through
  `/internal/answer`. Report per set: score distributions, abstention and empty-citation
  rates, EM/F1 without fallback.
  Acceptance: `eval/reports/dev2000/m7/signals.md` and JSON; the sets' build scripts
  rerun to identical files; no network call other than the one-time Wikidata query.
- **M7.2 Egress proxy, Wikipedia client and the fallback flow, internal only
  (backend-dev; devops for compose and CI).**
  `wiki-egress` (nginx, pinned digest) on `backend` + `egress`, fixed upstream
  `https://en.wikipedia.org`, only `GET /w/api.php`, fixed User-Agent (project name,
  version, public repo URL; no personal data), no forwarded client headers, access log
  off. `api` stays on `backend` only. In `api`: `WikiSource` with `live`, `record`,
  `replay` modes (`WIKI_MODE`; `record`/`replay` refused unless `INTERNAL_ROUTES_ENABLED`);
  one fixed query (system-design 15.4); strict response parsing, size cap, timeouts,
  breaker, global serial queue and caps, in-memory LRU; sanitizer (PI-5, PI-7, XSS-4) on
  every extract; passage budget 512 via `fitPassages`; `source: "wikipedia"` accepted on
  `/internal/answer` only. `WIKI_FALLBACK=off` by default.
  Acceptance: compose check (api networks == [backend]; wiki-egress config byte-equal to
  the committed file); e2e with a fake wiki server for found / no results / 429 / slow /
  oversized / malformed / injected text; marker test with zero hits in all container logs
  including wiki-egress; one manual live call on the dev machine shows the User-Agent
  and timing (recorded in `lessons.md`).
- **M7.3 Cassettes, fallback eval and trigger calibration (data-engineer).**
  Record Wikipedia responses once per set through `docker-compose.eval.yml` with
  `WIKI_MODE=record` (dev machine, dated, `ATTRIBUTION.md` next to the cassettes in
  `eval/cassettes/wiki/`), then replay only. Run the fallback on every question of every
  set (replayed), so each trigger rule can be scored offline without re-running.
  Fit the rule on the calibration splits (gen200, ooc-masked calibration): maximize
  recall on "corpus lacks it" subject to the false-trigger target on gen200; then report
  once on the held-out splits (gen200b, ooc-masked held out, ooc-recent) with Wilson 95 %
  intervals. Ablation: each signal alone, and with/without the top-1 corpus passage in
  the fallback prompt.
  Metrics: trigger rate per set; false trigger on "corpus has it" split two ways (corpus
  answer was right, EM 1, vs wrong); EM/F1 with vs without fallback on ooc sets and on
  triggered gen200b questions (paired sign test); "gold answer string in a fetched extract"
  rate (the web retrieval ceiling); citation share to `W` passages; HHEM against cited
  passages (offline); prompt tokens, TTFT and extra wall time per fallback; Wikipedia call
  latency from the recording run (labelled live, dev machine, date).
  Acceptance: replaying a stored fallback run twice gives identical prompts (sha256) and
  identical metrics; `eval/reports/dev2000/m7/summary.md` with every number above; ADR-045
  amended with the fitted rule; the offer/auto recommendation backed by the held-out
  numbers.
- **M7.4 Public path (backend-dev).**
  `done.fallback {eligible, reasons[]}` on free-text corpus asks, from the fitted rule (a
  spec test reads the committed calibration file, as `relevance-gate.spec.ts` does).
  `POST /api/ask` with `source: "wikipedia"` (free text only, 422 with `questionId`):
  same admission, counts as a generation, plus wiki caps (per-IP daily, global daily,
  per-minute). SSE events as in system-design 15.2. Web proxy allowlist unchanged (same
  route). OpenAPI updated.
  Acceptance: e2e with fake wiki + fake llm: offer shown for an abstaining fake answer;
  fallback ask streams `web_search` then `web_passages`, `token`, `done`; Wikipedia down
  gives `done {outcome: web_unavailable}` without generation and without opening the llm
  breaker; caps give 429/503 with Retry-After.
- **M7.5 UI (frontend-dev; e2e-tester).**
  "Search live Wikipedia" button only when `fallback.eligible`; the privacy note next to
  it ("Your question will be sent to Wikipedia, run by the Wikimedia Foundation");
  "Searching Wikipedia..." state; web passages in their own labelled block ("Live
  Wikipedia, not the evaluated corpus") with title, revision permalink, "excerpt",
  "Wikipedia contributors, CC BY-SA 4.0" and license link; citation chips `W1`/`W2` link
  to the permalinks built by `api`; failure states use fixed texts.
  Acceptance: Playwright with fake wiki + fake llm: offer, consent, stream, chips and
  attribution; XSS fixtures inside wiki extracts and titles render literally; axe clean.
- **M7.6 Deploy and measure on the VPS (devops; sre; security audit; Hamza deploys).**
  `WIKI_FALLBACK=offer` in prod only after M7.5; README privacy and attribution notes;
  measure on the VPS: Wikipedia call p50/p95, fallback TTFT and wall time at the 512
  budget, memory of wiki-egress; re-check the trigger's gen200 false-trigger rate on the
  served `full` corpus (as ADR-044 requires for the gate).
  Acceptance: fallback TTFT p50 on the VPS <= 15 s (ADR-028 target), or the web budget
  is lowered to one extract and re-measured; audit findings at high or critical fixed or
  accepted in writing; `docs/lessons.md` and the case study updated.

Acceptance criteria (M7 as a whole):
- A post-2017 free-text question on `rag-eval-lab.hamzabuilds.dev` gets the offer, and
  after the click a cited answer whose chips open the exact Wikipedia revisions used.
- gen200 answers are unchanged in offer mode (the corpus path is not modified); the
  gen200b false-trigger rate is reported with its interval and meets Hamza's target.
- With Wikipedia unreachable, asks still answer from the corpus and the fallback says
  "Wikipedia is unavailable" within its timeout.
- CI never calls Wikipedia: replay or fakes only.
Tests: unit (query builder, parser, sanitizer on extracts, budget at 512, trigger rule,
caps and breaker with a fake clock, cassette key canonicalization), e2e with a fake wiki
server, compose/config tests for wiki-egress, replay-based fallback eval, Playwright.

Stretch S1 (not committed): synthetic question generator calibration and the Kubernetes
docs adapter, as described in section 2.

After M5 or M6: writer agent produces README polish, `docs/case-study.md`, interview notes.

## 14. Test strategy summary (test-pyramid)

| Layer | Tooling | Where |
|---|---|---|
| Unit | pytest; Jest (NestJS default) or Vitest for web | metrics, normalization, RRF, dedup, subset selection, DTO validation, prompt/citation parsing |
| Integration | pytest + Postgres (CI `services:` with pgvector image); NestJS e2e with supertest | ingest, FTS/dense queries, migrations from scratch, API endpoints with fakes for ml/llm |
| Contract | OpenAPI from `@nestjs/swagger`; generated client types in `web` checked in CI | web vs api drift |
| Eval regression | `eval-gate.yml` | retrieval metrics vs baseline |
| E2E | Playwright (3 to 5 journeys) against compose with fake llm | search, ask, compare runs, failure explorer |
| Non-functional | k6 smoke, Trivy, gitleaks, npm audit, pip-audit, license scan | CI and M5 |

Determinism: temperature 0 and fixed seed for generation; exact search in CI; fixed
subsets by hashed ids; no sleeps (fake llm emits a scripted stream).

## 15. Risks and mitigations

| Risk | Impact | Mitigation |
|---|---|---|
| RAM pressure on the 7.7 GB VPS with no swap (OOM kills, exit 137) | demo down | section 10 budget (limits sum 4.75 GB est.), no torch or reranker live, `--no-mmap`, `oom_score_adj`, images built in CI (ADR-023), swapfile recommended, measure in M4 and M5 |
| mmap'd model weights evicted under memory pressure | answers take minutes while health checks stay green | `--no-mmap`, no swap for `llm` (ADR-020) |
| CPU generation too slow for a pleasant demo (3 AVX2 cores) | poor UX | short JSON answers, k_gen 3 with a token budget, prompt cache for the fixed system prompt, queue with visible status, honest timings, smaller fallback generator by measured rule (ADR-028) |
| Runtimes default to all host cores inside containers | oversubscription, latency spikes | explicit thread counts and cpusets for every runtime (ADR-020) |
| SSE buffered by Next.js compression or Traefik gzip | answer arrives in one block | route handler, `compress: false`, integration test, `curl -N` check after deploy |
| Coolify ignores compose limits, cpusets or `depends_on` conditions | budget not enforced | verify in M5; fallbacks in `system-design.md` section 13 |
| Postgres FTS with AND semantics matches almost nothing for long questions | misleadingly weak lexical baseline | OR query from lexemes (M1) |
| Dataset format on the HF Hub changes or loading script deprecated | ingest breaks | pin revision and read Parquet files directly; fallback to the original HotpotQA JSON file; committed `ci` fixture for CI |
| granite r2 models need recent `transformers` (ModernBERT) or reranker API differs | M2/M3 delay | pin library versions at implementation; drop the comparison embedder before dropping the schedule |
| HHEM needs `trust_remote_code` | supply-chain risk | eval-only, pinned commit hash, code reviewed once |
| HHEM weak on short-span answers | misleading faithfulness number | report caveat; open question 7 |
| Embedding numerics differ across CPUs, flaky CI gate | false failures | exact search in CI, tolerance calibrated in M3 |
| Readers compare numbers with HotpotQA leaderboards | credibility | README states the setting is different and not comparable |
| 3B model ignores citation format | broken citations | JSON-schema constrained decoding; compliance rate measured |
| ShareAlike obligations on data | license issue | attribution in UI, fixtures and dumps; data files under CC BY-SA, code under its own license |
| Scope creep (stretch, extra configs) | unfinished project | stretch only after M6; one fix in M6 |
| Postgres FTS is not BM25 | wrong claims | named "Postgres FTS" everywhere; optional bm25s reference run (open question 10) |
| M7: edited or vandalized Wikipedia text injects instructions or offensive text | one wrong or offensive answer under the site's name | sanitizer, no tools, 200-char schema, labelled "live Wikipedia" block with revision permalinks, offer mode, threat model M7.0 |
| M7: trigger fires on questions the corpus answers well, or never fires | confusing offers, or a feature that never shows | thresholds fitted on calibration splits and reported on held-out splits (M7.3); offer mode makes a false trigger cost one button |
| M7: Wikipedia slow, down or rate-limiting the VPS IP | fallback fails | 3 s timeout, breaker, serial requests, cache; the corpus answer is never blocked |
| M7: eval not reproducible because Wikipedia changes | numbers cannot be rerun | dated cassettes, replay-only in CI, a cassette miss is an error |

## 16. Recommendation: system-designer pass before building

This project has five containers on one memory-constrained host, a batch data flow
(embedding ~70k paragraphs with two models, plus eval runs that write per-question
results), and a request path with a single-slot CPU generator. Before M2 and M4,
the system-designer should go deeper on:
1. The RAM and CPU-core split between `llm`, `ml` and `db` on the VPS (threads, memory limits).
2. Where heavy jobs run (dev machine vs CI vs VPS) and how corpus data reaches prod.
3. Backpressure on `/api/ask` (queue size, timeouts, SSE through the Next.js proxy).
M1 can start without it.

Done on 2026-12-05: see `docs/system-design.md` and ADR-019 to ADR-028.

## 17. Open questions for Hamza

1. ANSWERED (known fact, fixed constraint, ADR-019): 4 vCPU AMD EPYC-Milan (AVX2, no
   AVX-512), 7.7 GB RAM, ~5.5 GB available to this stack, no swap, never upgraded.
2. Where should full ingestion and full eval run? DECIDED: on the dev machine (the VPS is
   ruled out), shipped as a release bundle (ADR-022), not pg_dump. Still open: the dev
   machine's CPU, RAM and WSL2 memory limit, which decide run times only.
3. Should the public demo store question text (for analysis), and if so with what
   retention? Default proposal: do not store it; store timings only.
4. Live demo: allow free-text questions, or only picking HotpotQA questions (where gold
   labels make the demo self-explaining)? Default proposal: both, picker first.
5. Will the GitHub repo be public (needed for free Actions minutes at this volume), and
   what license for the code (MIT suggested)? Data files stay CC BY-SA 4.0.
6. Local setup uses Docker Desktop with WSL integration. The oss-only skill lists Docker
   Desktop as something to replace with Docker Engine or Podman. It is dev tooling, not
   a project dependency, but do you want to switch to Docker Engine inside WSL?
7. HHEM on short answers: accept the caveat, or have the model also emit a one-sentence
   supporting statement that HHEM scores (more tokens, slower on CPU)?
8. `gen200` sample: natural bridge/comparison ratio of the validation split, or balanced
   100/100?
9. ANSWERED by the hardware facts: build in GitHub Actions and pull from GHCR (ADR-023).
   A build on the 7.7 GB, swapless VPS risks OOM-killing the live stack.
10. Add an offline true-BM25 reference run (bm25s, MIT) next to Postgres FTS, so the
    "BM25-like" claim can be checked? Small cost, eval-only.
11. Should the production Eval lab ever trigger runs, or stay read-only (proposal:
    read-only)? With the fixed envelope, read-only is effectively required.
12. PARTLY ANSWERED: the 1,906 MB "used" is everything that runs on the VPS today.
    Still open: will other projects be deployed next to this one later? This stack takes ~4.75 GB of limits; what remains (est. 1 to 2 GB) has to
    cover everything else, or this project adopts the smaller generator (ADR-028).
13. DECIDED: add a 2 GB swapfile with `vm.swappiness=10` (Hamza delegated the call;
    judged necessary). Hamza runs it on the VPS before M5; it goes in the deploy guide.
14. ANSWERED: 63 GB free on `/` (74 GB disk), well above the ~10 GB assumed.

### Decisions at the design checkpoint (Hamza, 2026-12-05)

Hamza approved the build with these defaults (open questions above are resolved by them):
- Other projects on the VPS: unknown; keep granite-4.0-micro 3B, switch via ADR-028 rule.
- Demo input: dataset question picker first, plus free text (token cap, "model output"
  label, kill switch).
- Question text is not stored; timings only.
- Global daily ask budget: 500/day.
- Repo public, code MIT; data CC BY-SA 4.0.
- Production Eval lab is read-only.
- `gen200`: natural bridge/comparison ratio of the validation split.
- HHEM on short answers: accept and document the caveat.
- Offline true-BM25 reference run (bm25s, MIT): yes, eval-only (M3).
- Docker Desktop -> Docker Engine in WSL: recommended to Hamza (dev tooling, his machine);
  the project must work with any Docker Engine >= 24 + Compose v2.
- Host facts: no IPv6; SSH reachable only over Hamza's Tailscale tailnet; Coolify
  dashboard internet-reachable (2FA recommended); GitHub 2FA enabled (2026-12-05);
  Traefik access logs stored on the VPS (retention to check before the README privacy note).

### M7 questions for Hamza (open, 2026-12-12; ADR-045)

1. Mode: **offer** (button plus privacy note, question sent only after the click;
   proposed) or **auto** (search without a click when the trigger fires, only if M7.3
   meets the target)?
2. False-trigger target on the held-out "corpus has it" set (`gen200b`). Note that the
   model already abstains on 0.020 of gen200 at k_gen 3, so a rule using abstention has
   at least that rate. Proposal: count only triggers where the corpus answer was right
   (EM 1) as "false", and choose a target after seeing the M7.1 distributions.
3. Source of the real post-2017 set (`ooc-recent`): Wikidata template questions (CC0,
   proposed), questions you write yourself (each with a Wikipedia revision link), or an
   existing time-sensitive QA dataset (only if its license is open and verified)?
4. Caps for fallback asks: per-IP per day and global per day (on top of 20 and 500
   generations). No default is proposed here; the security agent recommends values in
   M7.0.
5. Wikipedia language: English only (proposed, matches HotpotQA)?
6. May the egress proxy (`wiki-egress`, nginx) be added as a new container (est. 32 MB
   limit), or do you prefer `api` joining the `egress` network directly (system-design
   15.3 lists the trade-off)?
7. Offer the fallback also for questions picked from the dataset? Proposed: no, they
   are in the corpus by construction.

## 18. Change log

- 2026-12-05, system-designer: added the fixed hardware facts (header, section 10,
  ADR-019); live configs reduced to `fts`, `dense:bge`, `hybrid` (sections 2, 3, 8,
  ADR-027); `ml` split into `ml-serve` (ONNX, no torch) and `ml-cli` (section 4, 5);
  migrations moved to a one-shot (section 5, ADR-015 amended); ask flow with admission
  before retrieval, 429/503, `queued` events and k max 5 (sections 4, 8, 11, ADR-021,
  ADR-026); schema additions for versioning (section 7, ADR-022); RAM and CPU budget
  rewritten for 7.7 GB (section 10, ADR-020); milestone additions in M1, M2, M3, M4, M5;
  risks added (section 15); open questions 1, 2, 9 answered, 12 to 14 added. Details in
  `docs/system-design.md`.
- 2026-12-05, data-engineer (M2): ef_search chosen (200, ADR-035); eval stores gold
  ranks to depth 100 and ranked lists to depth 20 (ADR-034); ml-cli image and `fetch`
  one-shot (ADR-032); HNSW built through SECURITY DEFINER functions (ADR-033). Live
  serving stays FTS-only until M3, as planned.
- 2026-12-06, data-engineer (M3, ML part): ml-serve serves an explicitly chosen corpus
  (`SERVE_SUBSET`; ADR-036) and live `dense` (bge ONNX, HNSW ef_search 200) and `hybrid`
  (RRF k 60, 50 candidates per retriever), with parameters read from the evaluated config
  files (ADR-037); the bge files reach ml-serve through the read-only `models` volume in
  the dev compose (baking into the prod image stays M5). `/retrieve` is backward
  compatible: new timing keys and a 503 `not_ready`. `hybrid_rerank` with the granite
  reranker runs in ml-cli only; top N = 20, chosen on a fixed 500-question dev2000
  sample (ADR-039; the reranker does about 4 pairs/s here, lessons.md). On dev2000,
  `hybrid` (RRF) is worse than `dense` alone (ADR-009 amendment), so `dense` is the
  recommended default live config. `ml eval gate` and
  `eval/baselines/ci.json` with a per-group tolerance of one question (ADR-038). The
  dashboard read queries are in `apps/ml/tests/contract/runs_queries.sql`.
- 2026-12-06, backend-dev (M3, api part): `/api/runs*` on top of the shared read queries
  (section 8 table updated with the real shapes; `GET /api/runs/latest` added for the
  dashboard's main table), dense and hybrid live in compose, OpenAPI committed as
  `apps/api/openapi.json` for the web contract test (decisions.md, M3 api notes).
- 2026-12-06, frontend-dev (M3, web part): search page defaults to dense, with hybrid
  and FTS selectable and per-stage timings; Eval lab at `/eval` (runs table, compare
  view, failure explorer); `/api/runs*` added to the web proxy allowlist; contract test
  of the UI client against `apps/api/openapi.json`; Playwright journeys "compare two
  runs" and "open a missed question" (runs API mocked in the browser).
- 2026-12-06, devops (M3, CI part): `eval-gate.yml` runs `ml eval gate` in the ml-cli
  image on changes to the gate's inputs, not required until calibrated on runners
  (ADR-038; manual dispatch runs it 3 times in parallel); the e2e job fetches bge
  (cached), embeds the ci corpus and checks dense search end to end with
  `SERVE_SUBSET=ci`; the api integration step seeds runs as `ops` and fails on skipped
  tests; actionlint in the lint job (decisions.md, M3 CI notes).
- 2026-12-12, architect: M7 added (live Wikipedia fallback, approved by Hamza as a
  milestone after M5 and M6): section 13 M7 with sub-steps M7.0 to M7.6, section 17 "M7
  questions", ADR-045 (Proposed), system-design section 15, planned rows in oss-bom.
