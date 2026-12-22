# rag-eval-lab: system design

- Status: Proposed (refines `plan.md`, does not replace it)
- Date: 2026-12-05
- Author: system-designer agent
- Inputs: `plan.md` (architect), `decisions.md` ADR-001 to ADR-018, `oss-bom.md`, VPS facts
  reported by Hamza on 2026-12-05
- New ADRs from this pass: ADR-019 to ADR-028, plus amendments to ADR-002, ADR-013,
  ADR-014 and ADR-015 (see `decisions.md`)

Labels used in this document:
- **fact**: reported by Hamza from the real VPS.
- **est.**: an estimate from arithmetic or typical behavior, NOT a measurement.
- **target**: a goal we choose. It becomes a measured SLO only after M5.
- **verify**: a fact about a third-party tool (llama.cpp, Next.js, Traefik, Coolify, a model
  card) that we believe is true but must check against the pinned version. Record the
  result in `lessons.md`.

None of the benchmark numbers in this file are measured. Where latency depends on hardware
speed, the design gives a formula plus hypothetical scenarios, so the conclusions hold
whatever the measured rates turn out to be.

---

## 0. Fixed hardware envelope (fact, permanent)

| Item | Value (fact) |
|---|---|
| CPU | 4 vCPU, AMD EPYC-Milan (KVM), 1 thread per core (no SMT siblings visible) |
| ISA | AVX2, FMA, F16C present. **No AVX-512** |
| Cache | 2 MiB L2 total, 128 MiB L3 total (host L3, shared with other tenants) |
| RAM | 7,757 MB total. With Coolify running: used 1,906 MB, buff/cache 5,206 MB, available 5,851 MB |
| Swap | 0 (none configured) |
| Upgrade path | **None.** Hamza confirmed the VPS will not be upgraded. The design must fit permanently; there is no "upgrade later" escape hatch |

Working budget: **~5.5 GB for the whole rag-eval-lab stack** (available 5,851 MB minus
a margin for Coolify deploy helpers, Docker and the kernel; est.). The architect's plan
assumed 12 GB and does not fit this box as written. Sections 3 and 10 explain what changed.

---

## 1. Requirements

### 1.1 Functional (summary; full list in plan.md sections 2 and 3)
- Live search: `fts`, `dense` (bge), `hybrid`. `hybrid_rerank` and the granite embedder
  are evaluated offline and shown in the Eval lab, but they are **not live configs**
  (section 3, ADR-027).
- Ask: retrieval, then a streamed, cited, JSON-constrained answer from a local CPU model.
- Eval lab: read-only browsing of stored runs, comparisons and per-question failures,
  including the offline-only configs.
- Batch: ingest, embed, evaluate, and ship the results to production reproducibly.

### 1.2 Workload assumptions (nobody has measured traffic; these are assumptions)
- Portfolio demo traffic: est. tens to low hundreds of visitors per day, most of them
  idle readers. The risk is bursts: a link shared somewhere can bring est. 5 to 20
  concurrent visitors for a few minutes.
- Design rule: never fall over under a burst. Shed load with explicit, honest responses
  (429, 503 with Retry-After). Never queue without bound and never get OOM-killed.

### 1.3 Non-functional requirements

| Property | Target or estimate | Notes |
|---|---|---|
| Search latency `fts`, `dense`, `hybrid` | target p95 under 300 ms on the VPS | est. 30 to 150 ms of work, see 4.6 |
| Ask time to first token (idle, k_gen = 3) | target p50 under 15 s | needs a prompt processing rate of about 30 tok/s or more, see 4.6. Missing it triggers the generator fallback (ADR-028) |
| Ask total time | target p50 under 25 s | answers are short JSON |
| Generation concurrency | 1 running, at most 3 waiting | CPU-bound, single slot |
| Sustained ask throughput | est. 2 to 6 asks per minute | 60 s / job time, job time est. 10 to 30 s on 3 AVX2 cores |
| Availability | target: best effort, ~99% monthly | single node, no failover by design |
| Data durability | prod data is reproducible from release bundles | only `request_timing` is prod-only, and it is disposable |
| Memory | sum of container limits 4.75 GB (est.) against ~5.5 GB available | section 3.4 |
| Cost | 0 EUR beyond the existing VPS | GitHub Actions and GHCR are free for public repos (hosting exception) |

### 1.4 Back-of-envelope capacity

CPU cost per request (est., derivations in 4.6):
- `fts`/`dense`/`hybrid` search: tens of ms of CPU. Rate limits cap these, not CPU.
- Ask: one generation = prompt processing + token generation, est. 10 to 30 s of 3 cores.
- Live reranking (rejected for live, ADR-027): est. 3.5 to 15 s of CPU for 20 pairs on
  1 to 2 cores of this machine. That alone would justify dropping it from the live path,
  even before memory.

Storage (est.; full corpus; measured in M2 with `pg_relation_size`):

| Item | Estimate | Basis |
|---|---|---|
| `chunk` heap (text, sentences jsonb, tsvector) | 100 to 150 MB | 70k rows x ~1.5 to 2 KB |
| GIN index on `tsv` | 30 to 80 MB | typical ratio for short documents |
| `chunk_embedding` heap, per embedder | ~110 MB | 70k x (384 x 4 B + 8 B header + ~30 B tuple overhead), ~5 rows per 8 KB page |
| HNSW index (m = 16), per embedder | 130 to 200 MB | per element: vector 1,544 B + neighbor tuple (2m = 32 links x 6 B at layer 0, plus upper layers) + headers, ~4 elements per 8 KB page |
| `eval_result`, per full run (7,405 questions) | 3 to 6 MB | top-20 ids and scores + jsonb per row |
| One release in prod (bge only, ~30 runs) | 0.5 to 0.8 GB on disk | sum of the above |

The hot set Postgres needs in RAM for live queries is the bge HNSW index, the GIN index
and the chunk rows actually returned: est. 250 to 450 MB. That figure drives the db
settings in 3.3.

---

## 2. Components and request flow

### 2.1 Component diagram (production)

```mermaid
flowchart LR
  browser(["Browser"]) -->|HTTPS| traefik["Traefik (Coolify)"]
  subgraph vps["OVH VPS: 4 vCPU EPYC-Milan, 7.7 GB RAM, fixed"]
    traefik --> web
    subgraph stack["Coolify Docker Compose resource: rag-eval-lab (limits sum ~4.75 GB est.)"]
      web["web: Next.js<br/>UI + streaming /api proxy<br/>256 MB"]
      api["api: NestJS<br/>429 rate limit, 503 admission<br/>generation lane: 1 slot + queue 3<br/>256 MB"]
      ml["ml-serve: FastAPI + ONNX Runtime<br/>bge-small query embedding, FTS, HNSW, RRF<br/>1 thread, 512 MB"]
      llm["llm: llama-server<br/>granite-4.0-micro Q4_K_M<br/>cpuset 1-3, -c 1536, --no-mmap, 3 GB"]
      db[("db: Postgres 17 + pgvector<br/>shared_buffers 192 MB, 768 MB<br/>public + rag_rN schemas")]
      migrate["migrate (one-shot)"]
      llminit["llm-init (one-shot)<br/>GGUF download + sha256"]
      ops["ops (one-shot, manual)<br/>bundle import + activate"]
    end
    web --> api
    api -->|"POST /retrieve"| ml
    api -->|"stream, cancellable"| llm
    api -->|"read-only role"| db
    ml -->|"read-only role"| db
    migrate --> db
    ops --> db
    llminit -->|"models volume"| llm
  end
  gha["GitHub Actions<br/>build, test, scan"] --> ghcr[("GHCR public images")]
  ghcr -.->|"pull at deploy"| stack
  dev["Dev machine (ml-cli, torch)<br/>ingest, embed, rerank eval,<br/>HHEM, bundle export"] --> rel[("GitHub Release asset<br/>bundle + manifest + sha256")]
  rel -.->|"download at import"| ops
  hf[("Hugging Face Hub")] -.->|"first boot only"| llminit
  hf -.->|"CI build only"| gha
```

Changes from the plan's diagram, explained below:
- `ml` is split into a small serving image (ONNX Runtime, no torch) and an offline CLI
  image (torch).
- The reranker runs offline only.
- Migrations and the model download are one-shot services.
- The database holds versioned release schemas.
- Images come from GHCR instead of being built on the VPS.

### 2.2 `/api/ask` request flow, including failure paths

```mermaid
sequenceDiagram
  participant B as Browser
  participant W as web (Next.js)
  participant A as api (NestJS)
  participant M as ml-serve
  participant L as llm (llama-server)
  B->>W: POST /api/ask {question, config, k}
  W->>A: proxy (rightmost X-Forwarded-For, abort signal attached)
  A->>A: validate, per-IP rate limit
  alt rate limit or 1 ask already in flight for this IP
    A-->>B: 429 + Retry-After (plain JSON, no stream)
  else in-flight asks >= 4 or estimated wait > 45 s
    A-->>B: 503 + Retry-After = estimated wait (plain JSON, no stream)
  else admitted (queue ticket reserved)
    A-->>B: 200 text/event-stream opened, event "accepted"
    A->>M: POST /retrieve (deadline 2 s)
    alt ml down, 503 or timeout
      A-->>B: event "error" {code: retrieval_unavailable}, stream closed
    else ok
      M-->>A: ranked chunks + gold flags + stage timings
      A-->>B: event "retrieval"
      loop until the generation slot is free (max 45 s)
        A-->>B: event "queued" {position, etaS} or ": hb" every 10 s
      end
      alt llm circuit open or queue deadline passed
        A-->>B: event "error" {code: generator_unavailable or queue_timeout}
      else slot acquired
        A->>L: /v1/chat/completions stream=true, json_schema, max_tokens 128
        L-->>A: token deltas, then timings
        A-->>B: events "token" ... then "done" {answer, citations, timings}
      end
    end
  end
  Note over B,L: Client disconnect at any point: Traefik closes, web aborts its fetch,<br/>api drops the queue ticket or aborts the llm stream, llama-server stops the task<br/>at its next connection check (see 4.4).
```

### 2.3 Release flow (batch path to production)

```mermaid
flowchart LR
  ds[("HotpotQA at pinned revision")] --> ingest["dev: ml ingest<br/>corpus_hash"]
  ingest --> embed["dev: ml embed<br/>bge via ONNX (same as serving)<br/>granite via torch (eval only)"]
  embed --> evalr["dev: ml eval<br/>all configs incl. rerank<br/>runs tied to hashes"]
  evalr --> export["dev: ml bundle export<br/>COPY files + manifest + sha256"]
  export --> rel[("GitHub Release asset")]
  rel --> import["VPS ops one-shot: ml bundle import<br/>into new schema rag_rN"]
  import --> idx["build GIN + HNSW,<br/>ANALYZE (quiet hour)"]
  idx --> verify["verify: counts, hashes,<br/>ANN parity vs stored run"]
  verify -->|pass| activate["activate: ALTER ROLE ... SET search_path = rag_rN<br/>pools roll over within 60 s"]
  verify -->|fail| drop["drop rag_rN<br/>live release untouched"]
  activate --> keep["keep rag_r(N-1) for rollback,<br/>drop older"]
```

---

## 3. Resource isolation (question 1, redone for 4 vCPU / 7.7 GB / no swap)

### 3.1 Principles
1. **Containers see every host core.** `nproc` in a container, `os.cpu_count()` in Python
   3.12, ONNX Runtime, torch, the HF tokenizers library and llama.cpp all default to the
   host core count, not to the container's CPU allowance. Every runtime gets an explicit
   thread count.
2. **No oversubscription between heavy consumers.** llama.cpp kernels are
   barrier-synchronized: if one thread is descheduled, the others wait or spin, so a little
   contention causes a disproportionate slowdown (a convoy effect; size measured in M5).
3. **Do not cap llama.cpp with a CFS quota (`cpus:`) below its thread count.** Spinning
   threads burn quota and the whole group is throttled mid-layer. Pin it with `cpuset`.
4. **Only light work is live.** Nothing heavy runs on the VPS unless it serves a request:
   no image builds, no corpus embedding, no reranking, no eval jobs, no HHEM. The one
   exception is a release import, done at a quiet hour.
5. **Every byte a request can allocate is bounded in advance.** Context size, slots,
   prompt budget, output tokens, connection pools and Node heaps are all fixed.
   Without swap, any unbounded growth ends in an OOM kill.

### 3.2 CPU plan for 4 vCPU (concrete)

Cores are numbered 0 to 3. Each vCPU is a full core (1 thread per core, fact).

| Container | cpuset | Threads | `cpus:` cap | Notes |
|---|---|---|---|---|
| llm | `1-3` | `-t 3`, `-tb 3` | none (cpuset only) | sweep `-t 2` vs `3` with llama-bench in M5. Token generation is memory-bandwidth-bound and may not gain from the third thread |
| ml-serve | `0` | ONNX Runtime `intra_op_num_threads=1`, `inter_op_num_threads=1`, `OMP_NUM_THREADS=1`, `TOKENIZERS_PARALLELISM=false` | 1.0 | a query embedding is est. 10 to 40 ms on one AVX2 core |
| db | unpinned | `max_parallel_workers_per_gather=0`, `max_parallel_maintenance_workers=0` | none | queries are short; the scheduler puts them mostly on core 0 while llm keeps 1-3 busy |
| api, web | unpinned | Node single thread + libuv pool | none | light |
| Coolify, Traefik, Docker, kernel | unpinned (host) | | | est. well under one core at demo traffic |

What runs at the same time, and where:

| Activity | Cores | Duration (est.) | Concurrent with |
|---|---|---|---|
| One generation (prompt processing, then tokens) | 1-3 | 10 to 30 s | everything below |
| Query embedding (bge-small ONNX, ~25 tokens) | 0 | 10 to 40 ms | generation |
| FTS and HNSW queries, RRF | mostly 0 | 10 to 150 ms | generation |
| Node proxying, SSE writes, Traefik TLS | mostly 0 | ms | generation |
| Release import (index build, single worker) | mostly 0 | est. a few minutes, rare | generation, at a quiet hour |
| NOT on the VPS: corpus embedding, reranking, HHEM, eval runs, image builds | | | |

Why pin llm to 3 cores instead of using all 4 for prompt processing: with `-tb 4`, any
search, Postgres query or Coolify housekeeping preempts one llama.cpp thread and stalls
the other three at the next barrier. Pinning gives two predictable lanes: generation on
cores 1-3, and everything interactive on core 0. The cost is up to ~25% slower prompt
processing (est.) when the box is otherwise idle. M5 compares `cpuset 1-3, -tb 3` with
`unpinned, -tb 4` under a light parallel search load and keeps the better option. If
llama.cpp's own `--cpu-range` and `--cpu-strict` options are more convenient than Docker
`cpuset`, either works (verify).

ISA: no AVX-512, so llama.cpp and ONNX Runtime use their AVX2/FMA kernels. Check that the
`system_info` line printed by llama-server shows `AVX2 = 1` and that the upstream image's
runtime-selected CPU backend is not a generic fallback (verify).

### 3.3 Per-service settings

**llm (llama-server)**. Check every flag against `--help` of the pinned build; flags
change between builds.

| Flag | Value | Why |
|---|---|---|
| `-np` / `--parallel` | 1 | one CPU job at a time |
| `-c` / `--ctx-size` | **1536** (plan: 4096) | largest allowed prompt: system ~200 + question ~25 + passage budget 768 + headers ~50 = ~1,050 tokens, plus 128 output (est.). 1536 leaves margin and roughly halves the KV cache of a 4096 context, twice over |
| `-t`, `-tb` | 3, 3 | 3.2 |
| `-b` / `-ub` | 512 / 256 | prompts are short. A smaller ubatch shrinks the compute buffer at little cost on CPU (verify in sweep) |
| `--no-mmap` | on | 3.5 explains why, given no swap |
| `--cache-ram` (host-memory prompt cache in recent builds, if present) | **0** | if the pinned build has it, its default can be several GB. That alone would break the budget. Verify |
| `--timeout` | 120 s | server-side bound for a stuck connection |
| `--metrics` | on | internal only |
| `--jinja` | on, if not the default in the pinned build | Granite chat template |
| `-fa` | `auto` | lower attention memory |
| Per request | `cache_prompt: true`, `temperature 0`, fixed `seed`, `max_tokens 128` | the fixed system prompt prefix stays cached in the single slot |

KV cache size formula (architecture values come from the GGUF metadata printed at
startup; the numbers below are illustrative, not Granite's):
`KV bytes = 2 x n_layer x n_head_kv x head_dim x n_ctx x 2 bytes (f16)`.
Example: hypothetical 40 layers, 8 KV heads, head_dim 128 gives 160 KiB per token:
~240 MiB at ctx 1536 vs ~640 MiB at 4096. llama-server logs the exact KV and compute
buffer sizes at startup. Record them in `lessons.md`.

**ml-serve (FastAPI + ONNX Runtime, no torch)** (ADR-027)

| Setting | Value | Why |
|---|---|---|
| Embedding runtime | ONNX Runtime, **fp32** export of bge-small-en-v1.5 at a pinned revision, CLS pooling + L2 normalization in numpy | same numerics as the ingest path, because ingest uses this exact ONNX model too. One implementation, no train/serve skew (ADR-002 still holds) |
| Why not int8 for the query embedder | memory saved est. ~90 MB only, but int8 query vectors would no longer match fp32 document vectors exactly | skew is not worth 90 MB |
| Threads | as in 3.2 | |
| Uvicorn workers | 1 | |
| Inference execution | one worker thread behind a limiter of 1 (lane M), wait queue max 8, max wait 2 s, then 503 | keeps `/health` responsive |
| `HF_HUB_OFFLINE` | `1` | model baked into the image |
| DB pool (psycopg_pool) | max 3, `max_lifetime` 60 s | the lifetime drives release activation (6.5) |

**db (Postgres 17 + pgvector)**. Applied as `command: postgres -c ...` flags, no custom image.

| Setting | Value | Why |
|---|---|---|
| `shared_buffers` | 192 MB | the rest of the hot set (est. 250 to 450 MB) is served from page cache inside the container limit |
| `effective_cache_size` | 448 MB | planner hint, matches the container limit |
| `work_mem` | 4 MB | sorts are tiny (top 50) |
| `maintenance_work_mem` | 64 MB default. The import session sets 192 MB | HNSW build is slower when the graph does not fit (pgvector emits a notice), but it still completes. Measure the build time in the M5 import drill |
| `max_connections` | 20 | api 4 + ml 3 + ops + admin |
| `max_parallel_workers_per_gather`, `max_parallel_maintenance_workers` | 0, 0 | predictable CPU and memory |
| `jit` | off | |
| `random_page_cost` | 1.1 | SSD |
| `statement_timeout` | 2 s on runtime roles; none for the ops role | |
| `idle_in_transaction_session_timeout` | 10 s | |
| `log_min_duration_statement` | 500 ms | |
| Container `shm_size` | 128 MB | Docker's 64 MB default can fail parallel or large shared-memory operations. It costs nothing unless used |
| Memory lever if needed | HNSW on `halfvec` (expression index on `embedding::halfvec(384)`) | halves the index (est. 65 to 100 MB). Changes the evaluated index, so it needs its own ANN-vs-exact run. Not the default |

**api and web (Node 24)**: `NODE_OPTIONS=--max-old-space-size=128` (V8 heap well under
the 256 MB container limit). node-postgres pool max 4 with `maxLifetimeSeconds` 60.
Next.js standalone output, no image optimization at runtime (static assets only).

### 3.4 Memory budget against ~5.5 GB available (all est.)

| Container | `mem_limit` | Swap allowed | Expected steady RSS (est.) | Basis |
|---|---|---|---|---|
| llm (granite-4.0-micro Q4_K_M) | 3.0 GB | no | 2.45 to 2.75 GB | weights ~2.1 GB (plan's file size, verify at pin) + KV est. 0.1 to 0.25 GB at ctx 1536 + compute buffers est. 0.1 to 0.3 GB + runtime |
| ml-serve | 512 MB | if host swap exists | 0.2 to 0.35 GB | Python + FastAPI + ONNX Runtime est. 0.12 to 0.2 GB, bge fp32 ~0.13 GB, small activations |
| db | 768 MB | no | 0.35 to 0.6 GB | shared_buffers 192 MB + backends + page cache for the hot set (reclaimable) |
| api | 256 MB | if host swap exists | 0.1 to 0.18 GB | heap cap 128 MB |
| web | 256 MB | if host swap exists | 0.1 to 0.18 GB | heap cap 128 MB |
| **Sum** | **4.75 GB** | | **3.2 to 4.05 GB** | |
| One-shots (not concurrent with each other): llm-init 256 MB, migrate 64 MB, ops 384 MB | +0.06 to 0.38 GB while running | | | ops runs at a quiet hour; db may use up to its limit during the index build |
| Available for the stack (fact-derived) | ~5.5 GB | | | |
| **Headroom** | **~0.75 GB of limits; est. 1.45 to 2.3 GB of real use** | | | Coolify deploy helpers, image extraction, kernel |

Verdict: **the full live demo (3B generation + fts/dense/hybrid search + Eval lab) fits,
with modest headroom, if and only if** the following plan changes are made (all are in
this design):

| Change | Saves (est.) vs the plan |
|---|---|
| No torch in the serving path; bge via ONNX Runtime | ~0.4 to 0.8 GB |
| Reranker offline only (results still in the Eval lab) | ~0.6 GB + activations, and 3.5 to 15 s of CPU per rerank search |
| ctx 4096 to 1536, host prompt cache off | ~0.2 to 0.5 GB (and avoids a possibly multi-GB cache) |
| Postgres 1.5 GB to 768 MB; only bge vectors shipped to prod | ~0.7 GB |
| Node heaps capped, 384 to 256 MB limits | ~0.25 GB |
| Images built in CI, never on the VPS | avoids est. 1 to 3 GB build spikes, which would OOM this box |

What it costs the project:
- `hybrid_rerank` is not a live config. The Eval lab still shows its metrics and failures.
  The UI states it plainly: "evaluated offline; too expensive for this CPU".
- Generation context is capped (k_gen 3 default, max 5), as already recommended for latency.
- The box is nearly full: about 1 to 2 GB real headroom (est.). **Another memory-hungry
  project cannot run on this VPS at the same time** (open question 1).
- The torch path still exists in `ml-cli` (dev and CI), so the eval story keeps every model.

If the 3B model does not fit after measurement, or misses the latency target, the
fallback in ADR-028 frees est. ~1.2 to 1.5 GB and roughly halves generation cost.

Rule to switch to the fallback generator (checked in M4 on the dev machine with the same
limits, and confirmed in M5 on the VPS):
- measured llm peak RSS > 2.9 GB, or
- `free -m` "available" under 0.5 GB with the full stack under a test load, or
- VPS TTFT p50 at k_gen 3 > 15 s.

### 3.5 OOM avoidance without swap, and the swapfile recommendation

Without swap, anonymous memory cannot be reclaimed. The kernel's only options under
pressure are to drop page cache (including mmap'd model weights) or to kill a process.

Choice for llm: **`--no-mmap` plus a cgroup limit above its measured peak**.
- With mmap (the default), weights are file-backed page cache charged to the container.
  Under pressure the kernel silently drops them, and every token re-reads them from disk.
  Generation goes from seconds to minutes, with no error and no restart. That is the
  worst failure mode for a demo, because it looks like the site is broken while
  every health check stays green.
- With `--no-mmap`, weights are anonymous memory, the footprint is fixed and visible in
  `docker stats`, and a real shortage ends in a visible OOM kill and restart (est. tens of
  seconds), which the circuit breaker handles (7.1). Loading the file also fills page
  cache transiently, but that cache is reclaimable and does not cause an OOM.
- Alternative considered: mmap + `--mlock` (needs `cap_add: IPC_LOCK` and an unlimited
  memlock ulimit, which Coolify may not pass through). Same effect, more moving parts.

To keep the kernel from having to choose:
1. Bound every request (context, slots, prompt budget, `max_tokens`, pools, heaps).
2. Sum of limits (4.75 GB) below the available ~5.5 GB.
3. No builds, embedding jobs or evals on the VPS.
4. `oom_score_adj`: -500 for llm and db, default for web, api and ml-serve, so a host-level
   OOM kills a cheap, stateless service first.
5. **Add a swapfile: decided (2026-12-05), 2 GB, `vm.swappiness=10`** (Hamza's action
   on the VPS before M5; it is a host change). Purpose: absorb short spikes (Coolify deploy helpers, image
   extraction) and let idle anonymous pages (Coolify's PHP workers, idle Node heaps) move
   out of RAM, instead of OOM-killing something. Not a capacity extension: llm and db get
   `memswap_limit` = `mem_limit`, so their working sets never swap. Watch `si`/`so` in
   `vmstat 5` during M5: sustained swap traffic means the budget is wrong, not that swap
   is working. Disk cost: 2 GB.
   Without a swapfile the design still fits, but a deploy-time spike that overlaps a
   generation is more likely to kill a container.

### 3.6 Contention: what happens and how it is handled

| Situation | Expected effect (not measured) | Handling |
|---|---|---|
| Search during a generation | search runs on core 0, llm on 1-3. Shared memory bandwidth and L3 cause a small slowdown | cpuset split. Measured in M5 (ask TTFT with and without parallel search load) |
| Burst of asks | queue fills, then 503 with Retry-After | lane G admission (4.2) |
| Burst of searches | per-IP rate limits, lane M queue, then 503 | |
| Noisy neighbor (CPU steal; L3 is shared with other tenants) | everything slower. The honest timings in the UI show it | record `st` from `vmstat` in M5 |
| Release import (HNSW build, 1 worker) | core 0 busy for est. minutes; searches slower | quiet hour |
| Coolify redeploy of this stack | llm reload (est. tens of seconds); Ask unavailable meanwhile | deploy at quiet hours; UI shows "generator starting" |

---

## 4. The `/api/ask` path (question 2)

### 4.1 Lanes and ordering
- Admission first, then retrieval (lane M), then the wait for the generation slot (lane G).
  Retrieval overlaps the queue wait, so the visitor sees passages while queued.
  Admission is decided before any model work, so rejected requests cost nothing.
  The plan acquired the slot before retrieval; plan.md section 4 now has the new order.
- Lane G is a semaphore of 1 in `api` plus a FIFO queue. `api` never sends llama-server a
  second concurrent request. llama-server queues extra requests internally, with no cap
  and no deadline that we control. So `api` must be the only gatekeeper, also for
  `/internal/answer` and for the M6 decomposition call (which holds the slot across both
  generations).
- SSE events on one stream are ordered by construction (one connection, one writer).

### 4.2 Backpressure and status codes

| Condition | Response | Retry-After |
|---|---|---|
| Per-IP rate limit exceeded (plan values, 10 asks/min/IP) | 429, JSON, before any stream | seconds until the window resets |
| Same IP already has an ask in flight (new rule) | 429 `ask_in_progress` | 5 s |
| In-flight asks (running + waiting + retrieving) >= 1 + 3 | 503 `busy` | est. wait = in-flight x moving average job time, rounded up |
| Estimated wait > 45 s even if the queue has room (adaptive admission) | 503 `busy` | same estimate |
| Admitted, but the wait passes 45 s anyway | event `error {code: queue_timeout, retryAfterS}` | in the event body (headers already sent) |

429 means "you, this client, asked too often". 503 means "the server is at capacity for
everyone". The per-IP in-flight rule stops one visitor from filling the whole queue.
The plan's `busy {position}` SSE event is replaced by the 503 plus `queued` events.

### 4.3 Timeouts at each hop

| Hop | Timeout | Notes |
|---|---|---|
| Browser | 120 s overall, abort on navigation | fetch + ReadableStream (EventSource cannot POST) |
| Traefik | Coolify defaults | the Traefik v3 entrypoint `readTimeout` (60 s default) covers reading the request, not streaming the response. `writeTimeout` default 0, idle 180 s. Verify Coolify's config |
| web to api | connect 2 s, headers 5 s, no body idle timeout | api flushes headers at admission and sends a heartbeat every 10 s |
| api to ml `/retrieve` | 2 s including ml's lane wait | retry once on connection refused only, and only within the deadline (reads are idempotent) |
| api queue wait | 45 s | then `queue_timeout` |
| api to llm | connect 2 s, first token 40 s, total 60 s | never retried (expensive). The user can retry |
| api and ml to db | pool acquire 1 s, `statement_timeout` 2 s | |
| Whole ask | 120 s hard deadline | |
| Circuit breaker on llm | open after 3 consecutive failures or timeouts, for 30 s, then one half-open probe of llm `/health` | small own class with unit tests |

### 4.4 Cancellation when the client disconnects

Each link is tested in M4:
1. The browser closes the tab, and Traefik closes its upstream connection to `web`.
2. The Next.js route handler's `request.signal` fires and is passed to the upstream fetch
   to `api`. Some Next.js versions reportedly do not fire it reliably, so verify with the
   pinned version in an integration test.
3. NestJS: `res.on('close')` while `!res.writableEnded` triggers an `AbortController`:
   - waiting in the queue: the ticket is removed;
   - in retrieval: the call to ml is aborted (ml skips the inference if it has not started);
   - in generation: the streaming fetch to llama-server is aborted.
4. llama-server in streaming mode cancels the task when a write to the closed connection
   fails (verify on the pinned build). During prompt processing nothing is written, so it
   may only notice afterwards. Worst case, a cancelled ask still costs one prompt
   processing (est. 6 to 25 s on this CPU, 4.6).
5. `api` frees lane G when the upstream stream closes. If llama-server is still finishing a
   cancelled task, the next request waits briefly inside llama-server. Its measured TTFT
   includes that wait, so the numbers stay honest.

Consequence: `api` always uses `stream: true` towards llama-server, also for
`/internal/answer` (which collects the stream inside `api`).

M4 test: start an ask at k_gen 5, disconnect after the `retrieval` event, then use
llama-server `/slots` (internal) to check the slot is idle within 30 s. Record the result
in `lessons.md`.

### 4.5 Streaming through Next.js and Traefik: pitfalls and rules
1. Use a Route Handler (`app/api/[...path]/route.ts`, `runtime = 'nodejs'`,
   `dynamic = 'force-dynamic'`) that returns `new Response(upstream.body, { headers })`.
   Never await the full body. Do not use `rewrites()` for the SSE route.
2. Set `compress: false` in `next.config`. Next.js's built-in gzip can buffer a stream.
3. Coolify may add a gzip middleware: test with `curl -N`. If `text/event-stream` shows
   `Content-Encoding: gzip`, or events arrive in bursts, turn gzip off for this resource
   (verify Traefik's default exclusions).
4. `api` sends `Content-Type: text/event-stream`, `Cache-Control: no-cache, no-transform`
   and `X-Accel-Buffering: no`. `web` forwards them and drops `Content-Length` and
   hop-by-hop headers.
5. NestJS: write to the raw response (`@Sse()` is GET-only), call `res.flushHeaders()` at
   admission and `socket.setNoDelay(true)`, and add no compression middleware.
6. Send a heartbeat comment `: hb` every 10 s while queued and during prompt processing.
7. `web` reads the small request body (max 16 KB) and forwards it as a whole. This avoids
   the edge cases of streaming request bodies.
8. Client IP: forward the rightmost `X-Forwarded-For` entry (added by Traefik), never the
   client-controlled leftmost one. The security agent confirms.
9. JSON-constrained output streams JSON fragments. `api` parses them incrementally and
   emits only the growing `answer` string as `token` deltas. If `finish_reason` is
   `length`, emit `error {code: truncated}`. The schema limits (answer max 200
   characters, max 4 citations) keep a valid answer well within `max_tokens` 128
   (est. under 80 tokens).

Integration test (M4): through `web`, with a fake llm emitting one token every 200 ms,
the first `token` event must reach the client before the fake llm finishes.

### 4.6 Latency budget and the context-size trade-off

| Stage | Estimate (idle system) | Basis |
|---|---|---|
| TLS, Traefik, web proxy, api validation and admission | 5 to 30 ms | typical |
| Query embedding, bge-small ONNX, ~25 tokens, 1 AVX2 core | 10 to 40 ms | small encoder |
| FTS top 50 with `ts_rank_cd` | 5 to 150 ms | rank computed per matching row. An OR query (10.1) matches many rows |
| HNSW top 50 (ef_search 40 to 200) | 2 to 30 ms | index in memory |
| RRF, chunk fetch, gold flags | 2 to 15 ms | |
| Queue wait | 0 to 45 s | admission cap |
| Prompt processing | uncached prompt tokens / pp rate | scenarios below |
| Token generation | output tokens (est. 15 to 60) / tg rate | scenarios below |

Prompt size (est.; HotpotQA paragraphs average roughly 100 to 150 generator tokens,
measured at ingest as `n_tokens_gen`): fixed system prompt ~200 tokens (cached across
requests), question ~25, per passage ~130 + ~10 for the "[n] Title:" header.

TTFT scenarios (the pp rates are hypothetical, not benchmarks; M5 measures them with
llama-bench and llama-server's own `timings`):

| k_gen | Uncached prompt tokens (est.) | pp = 20 tok/s | pp = 40 tok/s | pp = 80 tok/s |
|---|---|---|---|---|
| 3 | ~450 | ~22 s | ~11 s | ~5.6 s |
| 5 | ~750 | ~37 s | ~19 s | ~9.4 s |
| 10 (no longer allowed) | ~1,450 | ~72 s | ~36 s | ~18 s |

Token generation for ~30 output tokens adds 2 to 10 s at 3 to 15 tok/s (also scenarios).
A ~1.5B fallback model needs roughly half the FLOPs per token of the 3B model (est., from
parameter counts), so its pp and tg rates would be roughly double on the same cores.

Trade-off:
- ADR-007 fixes chunk size (one paragraph). The levers are k_gen, a per-passage cap and a
  total passage budget.
- Quality ceiling: a multi-hop answer needs both gold paragraphs in the context. The
  ceiling is `both_hit@k_gen` of the live config, measured in M2/M3.
- Cost: each extra passage adds ~140 tokens (est.), so 1.75 to 7 s of TTFT in the
  scenarios above, and it holds the single slot that much longer for everyone queued.

Recommended default (ADR-026):
- `k_gen = 3`. Passages fill a **768-token passage budget** in rank order (generator
  tokens). Each passage is capped at 256 tokens and truncated at a sentence boundary;
  the `sentences` field keeps citation sentence ids valid.
- `/api/ask` accepts `k` from 1 to 5 (the plan allowed 10).
- Move the default to 5 only if two conditions hold. First, the M4 generation eval shows
  an F1 gain at k_gen 5 whose paired bootstrap interval excludes 0. Second, VPS TTFT p50
  at k_gen 5 stays under 15 s.
- `api` sums `n_tokens_gen` before sending and never exceeds ctx 1536 minus 128.

Prompt layout for cache reuse: static instructions first, then passages, then the question.
Check that the chat template injects no per-request text (such as a date) before our
system message. Render it once through llama-server's template endpoint (verify).

---

## 5. Data

### 5.1 Storage choices
One Postgres 17 + pgvector instance runs as a service inside the compose resource
(ADR-024). That keeps `shm_size`, the `command` flags, the memory limit and the startup
order under version control.

Schemas in production:
- `rag_rN` (one per release): `corpus`, `document`, `chunk`, `question`, `question_gold`,
  `embedder`, `embedding_set`, `chunk_embedding` (bge only), `question_embedding`,
  `eval_run`, `eval_result` (all configs, including offline-only ones). Immutable once
  active; runtime roles can only SELECT.
- `public` (operations, kept across releases): `request_timing`, `release`, dbmate's
  `schema_migrations`.

Dev and CI use a single schema (`rag`).

### 5.2 Schema additions (on top of plan.md section 7)

| Table / column | Purpose |
|---|---|
| `corpus.corpus_hash text unique` | sha256 over the sorted `(external_ref, content_hash)` list + adapter name and version + dataset revision + subset |
| `corpus.status` (`loading`, `ready`) | ingest can restart |
| `chunk.uid text unique` | stable content key (hash of title + normalized text). Releases can be compared without serial ids |
| `chunk.n_tokens_gen int` | token count with the **generator's** tokenizer (pinned HF tokenizer files, `tokenizers` library). The plan's `n_tokens_embedder` counts bge WordPiece tokens and cannot size LLM prompts. If the fallback generator is adopted, this column is recomputed with its tokenizer |
| `embedder.runtime` (`onnx-fp32`, `torch-fp32`) and `embedder.artifact_sha256` | records which runtime and which exact model file produced the vectors |
| `embedding_set(id, corpus_id, embedder_id, preprocessing_version, n_vectors, embeddings_hash, index_params jsonb, status, created_at)` | one row per (corpus, embedder) set of vectors. `embeddings_hash` = sha256 over sorted `(chunk uid, vector bytes)` |
| `question_embedding(question_id, embedder_id, embedding)` | query vectors from eval. Retrieval runs can be replayed with SQL alone, and the post-import ANN parity check needs no model |
| `eval_run.corpus_hash`, `eval_run.embedding_set_ids int[]`, `eval_run.search_mode`, `eval_run.run_key` | `run_key` = sha256(corpus_hash, embeddings hashes, config_hash, code_version, search_mode). Not unique: repeated runs with the same key are the reproducibility check |
| `eval_run.live_available bool` (derived from config) | the UI marks offline-only configs |

Indexing: GIN on `chunk.tsv`; one HNSW index on the bge vectors in prod (granite vectors
are not shipped); btree on `question.external_id`, `question_gold.question_id` and
`eval_run.created_at`. `eval_result` is read by `run_id` (PK prefix), so it needs no extra
index.

### 5.3 Consistency model
- Single node, so reads are strongly consistent. A release is immutable, so it is a
  consistent snapshot.
- `ml` returns gold flags together with the results in `/retrieve` (one connection, one
  release). `api` therefore never combines data across an activation. Dashboard pages
  loaded across an activation can mix releases; that window is accepted.
- `request_timing` inserts are best-effort and asynchronous.

### 5.4 Retention
- Eval runs: forever (a few MB each).
- `request_timing`: 30 days, purged by a daily timer in `api` (DELETE on that table only).
  No question text is stored.
- Release schemas: the active one + the previous one; older ones are dropped at the next import.
- Traefik access logs: managed by Coolify; the README privacy note covers them.

### 5.5 Migration strategy
- dbmate with plain SQL, run by a one-shot `migrate` service with the owner role before
  `api` and `ml-serve` start. Runtime roles have no DDL rights (ADR-015 amended).
- Additive changes are applied in place to `public` and to the live release
  (expand/contract).
- Breaking changes to corpus tables ship as a new release bundle. The manifest records the
  migration version, and import refuses a mismatch.

---

## 6. Batch path and releases (question 3)

### 6.1 Where each job runs

| Job | Where | Run time (est.) |
|---|---|---|
| Ingest `full` | dev machine | minutes |
| Embed `full` with bge (ONNX fp32, same model file as serving) | dev machine | ~9M tokens x 2 x ~22M non-embedding params ≈ 4e14 FLOPs: est. 0.5 to 1.5 h on a multi-core desktop. On the VPS it would take hours and compete with the demo |
| Embed `full` with granite-small-r2 (torch) | dev machine | similar |
| Retrieval eval, non-rerank configs | dev machine | minutes |
| Retrieval eval `hybrid_rerank` | dev machine, overnight for `full` | est. 2 to 8 h for 7,405 questions. `dev2000` first |
| Generation eval `gen200`, k_gen 3 and 5, + HHEM | dev machine | est. 1 to 3 h. The dev host is labeled in the run. VPS latency comes from the M5 script, not from this run |
| CI gate on `ci` subset (exact search) | GitHub Actions (public runners: 4 vCPU / 16 GB per GitHub docs, verify) | minutes. `hybrid_rerank` on `ci` nightly or manual |
| ONNX vs sentence-transformers parity test for bge | GitHub Actions | seconds: cosine of ONNX vs torch embeddings on fixture texts above 0.9999 |
| Bundle export/import round trip on `ci` subset | GitHub Actions | minutes. Tests the deploy path on every PR |
| Bundle import + index build | VPS, ops one-shot, quiet hour | est. minutes |
| VPS latency measurements, llama-bench sweep | VPS (Hamza runs them) | minutes |

Dev machine: WSL2 caps memory at 50% of host RAM by default. Its specs are still plan
open question 2. If it is too slow, a manual GitHub Actions workflow can build the bundle
(6 h job limit). The bundle format does not depend on where it was built.

### 6.2 Versioning and reproducibility
Each run records `corpus_hash`, `embeddings_hash` per embedding set, `config_hash`,
`code_version`, `model_revisions` (HF commits, ONNX and GGUF sha256), `search_mode` and
`host`. For the README:
- Production serves the exact vectors the runs used: they are shipped, not recomputed.
  Recomputing on another CPU could differ in the last bits.
- HNSW is rebuilt at import, so the prod graph is not the dev graph. The parity check
  (6.5) measures the difference.
- Generation at temperature 0 with a fixed seed is deterministic for a given build,
  thread count and CPU. The run's `host` records all three.

### 6.3 Idempotency
- `ml ingest`: same `corpus_hash` and status `ready` means no-op. Status `loading` means
  delete and redo (one transaction).
- `ml embed`: `ON CONFLICT DO NOTHING`, batched commits, so it resumes after a crash. HNSW
  is built after the bulk load. The set becomes `ready` after the index and hash exist.
- `ml eval`: append-only runs: `running`, then `complete` or `failed`. The UI lists
  complete runs only.
- `ml bundle import`: keyed by the manifest hash. A half-imported schema is dropped and
  redone.

### 6.4 Bundle format (ADR-022)
- `ml bundle export --embedders bge --include-runs all` writes one gzip-compressed
  `COPY ... (FORMAT csv)` file per table and a `manifest.json` (migration version, hashes,
  row counts, sha256 per file, Postgres and pgvector versions, git SHA, CC BY-SA 4.0
  attribution). Floats round-trip exactly in text format since Postgres 12.
- Size est. 150 to 250 MB compressed. Published as a GitHub Release asset of the public
  repo, with the license notice. It is used at deploy time only, never at runtime.
- Granite vectors are not shipped: no live config uses them, and their runs ship anyway.
  This saves est. 250 to 300 MB of disk and keeps their index out of RAM.
- `ml bundle` lives in `ml-serve` (it needs only psycopg), so the ops one-shot uses
  the small image.
- As built (M5, ADR-022 amendment and ADR-051): one uncompressed tar of gzip CSV files
  plus `manifest.json`, `LICENSE`, `NOTICE`; the generated `tsv` column is not shipped;
  one corpus with vectors (served) plus optional corpora without vectors for their runs;
  the sha256 must be committed in `releases/` (baked into the ml image); a separate
  `bundle-fetch` one-shot (egress, no credentials) downloads, `ops` (no egress) imports.

### 6.5 Updating production without downtime
1. Hamza runs the ops one-shot on the VPS: `ml bundle import <url> <sha256>`.
2. It creates `rag_rN`, runs the migrations into it, COPYs the data, builds GIN and HNSW
   (single worker, `maintenance_work_mem` 192 MB), runs `ANALYZE`, and records the import
   in `public.release`. The live schema is untouched.
3. Verify (any failure aborts the import):
   - row counts and hashes match the manifest;
   - the SQL-only ANN parity check replays the stored `dense:bge` run on `dev2000` from
     `question_embedding`, and the top-10 overlap must be at least a threshold set in M2
     (e.g. 0.98);
   - an FTS smoke query finds a known gold paragraph.
4. Activate in one transaction: `ALTER ROLE api_ro SET search_path = rag_rN, public` (same
   for `ml_ro`), and mark the release active. New connections pick up the new path. Pools
   have a 60 s max lifetime, so within ~60 s every connection is on the new release.
   In-flight queries finish on the old schema. No restart, no errors.
5. Rollback: the same `ALTER ROLE` back to `rag_r(N-1)`.
6. The next import drops anything older than the previous release.

Running one-shot services through Coolify must be checked in M5 (assumption A3). The ops
role's credentials exist only in the ops service's environment.

As built (M5, ADR-051): step 2 clones `rag_rN` from the template schema `rag` through
SECURITY DEFINER functions instead of running the migrations into it, and steps 2 and 3
are one transaction (a failure leaves no schema). Step 4's ALTER ROLE runs inside
`public.release_set_search_path`, owned by the NOLOGIN role `rag_release`. Commands:
`docs/deploy.md` step 11.

---

## 7. Reliability (question 4)

### 7.1 Failure modes

| What fails | Detection | What happens | Recovery |
|---|---|---|---|
| llm slow (CPU steal, long prompt) | stage timings, TTFT deadline 40 s | queue grows, adaptive admission returns 503 earlier, timings show the truth | automatic |
| llm down, OOM-killed or loading | connect error, llm `/health` 503, breaker opens | Ask shows passages, then `generator_unavailable`. Search and Eval lab work | Docker restart. Reload est. tens of seconds (2.1 GB from local disk) |
| llm-init download fails (HF unreachable on first boot) or checksum mismatch | one-shot exits non-zero, partial file deleted | llm does not start; everything else works | redeploy later. After the first success the volume has the file |
| ml-serve down | connect error, ml `/health` | Search and Ask fail with `retrieval_unavailable`. Eval lab and question picker work | restart. The model is baked in and small, so startup takes seconds (est.) |
| ml lane saturated | ml 503 | search 503 with Retry-After | automatic |
| db down | api readiness fails | everything except the static UI fails; banner shown | restart. Worst case, re-import the bundle (est. minutes) |
| Host memory pressure | `free -m`, swap activity, kernel log | with swap: idle pages move out. Without: OOM kill, `oom_score_adj` sends it to web/api/ml before llm/db | 3.5 |
| Silent weight eviction (if mmap were used) | not detectable by health checks | minutes per answer | prevented by `--no-mmap` |
| Disk full | Postgres and Docker errors | imports and timing inserts fail; reads mostly work | prune images and old release schemas |
| Bad release activated | parity check prevents most cases | wrong data shown | `ALTER ROLE` rollback |
| SSE buffered by Next.js or Traefik | integration test, `curl -N` | answer arrives in one block | 4.5 |
| Disconnect storm | aborted requests in logs | each abort can still burn one prompt processing | per-IP in-flight limit |
| Truncated or invalid model output | `finish_reason`, JSON validation | `error {truncated or invalid_output}`, counted in compliance | schema and `max_tokens` sizing |
| VPS or Coolify down | external uptime check (optional, Uptime Kuma) | full outage | out of scope: single node |

Degradation matrix:

| Component down | Ask | Search (live configs) | Eval lab | Question picker |
|---|---|---|---|---|
| llm | retrieval only, clear message | ok | ok | ok |
| ml-serve | fails | fails | ok | ok |
| db | fails | fails | fails | fails |
| api | fails | fails | fails | fails (web shows banner) |

Rejected: an FTS fallback in `api` when `ml` is down. It would be a second retrieval
implementation, against the plan's boundary rule.

### 7.2 Health vs readiness per service

Traefik's Docker provider skips containers whose health status is not `healthy` (verify
for Coolify's Traefik). So `web`'s Docker health check must be liveness only. If it
depended on `api`, an api problem would take the whole site off the router instead of
showing a degraded page.

| Service | Liveness (Docker HEALTHCHECK) | Readiness (reported) | start_period |
|---|---|---|---|
| web | `GET /healthz`, no dependencies | the UI calls `api /health` to show banners | 20 s |
| api | `GET /health/live` | `GET /health`: 200 if db answers within 500 ms; ml, llm and breaker status reported but not fatal | 20 s |
| ml-serve | `GET /health/live` | `GET /health`: model loaded and warmed with one dummy inference, db reachable | 30 s |
| llm | built-in `GET /health` (503 while loading, verify) | same | 180 s |
| db | `pg_isready` | release readiness is checked at import | 30 s |
| one-shots | exit code | | |

### 7.3 Startup order
```
db (healthy) -> migrate (completed) -> api, ml-serve
llm-init (completed) -> llm
api -> web (started)
```
`api` does not wait for ml or llm to be healthy. It starts degraded and reports status.
Long-running services use `restart: unless-stopped`; one-shots use `restart: "no"`.
That Coolify honors the `depends_on` conditions is assumption A2.

### 7.4 Model files (ADR-025)

| Model | Size | Location | Why |
|---|---|---|---|
| Generator GGUF (granite-4.0-micro Q4_K_M, or the ADR-028 fallback) | ~2.1 GB (fallback est. ~1 GB) | `models` volume, downloaded by `llm-init` at a pinned commit to `.part`, sha256-verified, renamed atomically, skipped if present and valid | upstream llm image stays unmodified. Changing the model needs no rebuild. Download at first start is allowed by the oss-only skill |
| bge-small-en-v1.5 ONNX fp32 | ~0.13 GB | baked into the `ml-serve` image, own layer, `HF_HUB_OFFLINE=1` | immutable and fast to restart, on the search path |
| granite-small-r2, granite reranker r2, HHEM | eval only | `ml-cli` image / dev HF cache | not in production |

`llm-init` reuses the `ml-serve` image (it has `huggingface_hub`), so it adds no extra image.

### 7.5 Backups and recovery
- Bundles are the source of truth for corpus, vectors and runs (checksummed, versioned,
  published). The dev DB is the system of record.
- `request_timing`: disposable. Optional weekly `pg_dump -t public.request_timing`.
- RPO for corpus and runs = 0. RTO = fresh volume + import, est. minutes, measured once in
  the M5 restore drill.
- Coolify's built-in DB backups apply to standalone database resources, which this design
  does not use (ADR-024). Bundles make them unnecessary.

---

## 8. Images and build (question 5, ADR-023)

| Image | Base and content | Size (est.) | Built where |
|---|---|---|---|
| web | Node 24 slim, Next.js standalone | 0.15 to 0.3 GB | GitHub Actions |
| api | Node 24 slim, prod deps only | 0.15 to 0.3 GB | GitHub Actions |
| ml-serve | Python 3.12 slim + FastAPI + ONNX Runtime + tokenizers + numpy + psycopg + bge ONNX model | 0.35 to 0.6 GB | GitHub Actions |
| ml-cli | Python 3.12 slim + torch CPU + transformers + sentence-transformers + ONNX Runtime + ranx, pandas, pyarrow, HHEM deps | 1.8 to 3 GB | GitHub Actions. Used on dev and in CI, never deployed |
| migrate | upstream dbmate + `db/migrations` | under 50 MB | GitHub Actions |
| llm | upstream `ghcr.io/ggml-org/llama.cpp:server-<build>`, pinned by digest | as published | not built |
| db | upstream `pgvector/pgvector:<ver>-pg17`, pinned by digest | as published | not built |

Rules:
- In `ml-cli`, install torch from the CPU index (`download.pytorch.org/whl/cpu`). A plain
  `pip install torch` pulls the CUDA build, est. several GB more.
- The bge ONNX file is either the one published in the model repo (verify that the pinned
  revision has an `onnx/` export) or an export made once with `optimum` (Apache-2.0) in
  `ml-cli`, checked by the parity test and stored with its sha256.
- Lock files with hashes. Models go in their own layer.

**Build in GitHub Actions and push to GHCR.** Building on the VPS is ruled out.
- With 7.7 GB, no swap and a stack that uses ~4 GB, a Docker build on the VPS (especially
  `ml-cli` with torch) would likely OOM-kill live containers or fail with exit 137.
  Coolify building even the small images competes for RAM and CPU with the demo.
- CI already builds the images for Trivy and e2e tests, so the tested artifact is the one
  deployed (immutable `sha-<gitsha>` tags, digests recorded).
- Free for public repos (hosting exception), and not a runtime dependency
  (`docker compose up --build` still works locally).
- Costs:
  - GHCR packages must be made public once (verify the default visibility).
  - `docker-compose.prod.yml` uses `image:` only; the local `docker-compose.yml` keeps `build:`.
  - Deploys need a tag bump or a Coolify redeploy. A webhook from Actions would put a
    Coolify API token into GitHub secrets, which is Hamza's call; the default is manual.
- Build cache: buildx with the GitHub Actions cache backend.

---

## 9. Scaling: what breaks first

The VPS will not be upgraded, so every mitigation below must work on this box or be a
documented limit.

| Growth | Breaks first | Mitigation on this box | Production version (documented, not built) |
|---|---|---|---|
| 10x ask traffic | lane G: queue full, 503s | answer cache in `api` for dataset questions. Temperature 0 makes answers deterministic per (question id, config, k, prompt version, GGUF sha, threads), so a small in-memory LRU (est. a few MB) serves repeats, labeled "cached, computed at ..." with a "regenerate live" button | separate inference tier or GPU, several replicas, queue in Valkey |
| 100x ask traffic | the CPU itself | show the stored `gen200` answers for dataset questions when busy; free-text questions get 503 | same |
| 10x searches | core 0 (query embedding + Postgres) | rate limits; the bge query embedding could be cached per normalized question | ml replicas |
| 10x corpus (~700k paragraphs) | RAM: bge vectors est. ~1.1 GB + HNSW est. 1.3 to 2 GB, far beyond the 768 MB db limit | not feasible live at full precision. `halfvec` or binary quantization with exact re-scoring could make est. 0.3 to 0.6 GB work. Embedding time est. 5 to 15 h on dev | dedicated vector store, larger host |
| 100x corpus | everything | not feasible on this box | separate batch pipeline, sharded ANN |
| 10x stored eval runs | nothing (est. 4 MB per full run) | | |

---

## 10. Review of the current plan (question 6)

### 10.1 Wrong or likely to bite
1. **The plan's RAM budget assumed 12 GB.** The real envelope is 7.7 GB with ~5.5 GB
   available and no swap, permanently. At the plan's settings (torch in serving,
   live reranker, ctx 4096, db 1.5 GB) the stack needs est. 6.2 to 7.5 GB and does not fit.
   Fixed by 3.4.
2. **FTS query semantics.** `websearch_to_tsquery` and `plainto_tsquery` require ALL terms
   to match. A 15-word question often matches zero or very few paragraphs, so the lexical
   baseline would look bad for the wrong reason. Build an OR query from the question's
   lexemes (lexemes from `to_tsvector`, joined with `|`, passed to `to_tsquery`, fully
   parameterized). The data-engineer confirms this in M1/M2 and records AND vs OR in
   `lessons.md`.
3. **`n_tokens_embedder` cannot size LLM prompts.** Added `n_tokens_gen` (5.2).
4. **`/api/ask` allowed k up to 10.** Capped at 5 with a token budget (4.6).
5. **mmap'd weights + memory pressure + no swap = silent slowdown.** Fixed with
   `--no-mmap` (3.5). Also check the pinned build's host prompt cache default.
6. **Runtimes default to the host core count.** Explicit threads and cpusets (3.2).
7. **`ml` runs migrations at startup**, which puts DDL credentials in the public request
   path. Moved to a one-shot `migrate` service (ADR-015 amended).
8. **`busy {position}` as an SSE event** mixes queued with rejected. Replaced by a 503
   plus `queued` events (4.2).
9. **No per-IP in-flight limit**: one visitor could fill the queue. Added.
10. **The reranker on the live path** costs est. 3.5 to 15 s of CPU and ~0.6 GB on this
    box. It is now offline-only, and the live default is chosen by quality among live
    configs (ADR-027).
11. **HNSW is rebuilt on restore**, so the prod graph differs from the evaluated one. The
    parity check covers it (6.5).
12. **Coolify building images on the VPS** would almost certainly OOM on this box.
    GHCR (ADR-023).

### 10.2 Still risky, with mitigations in the design
- SSE through Next.js and Coolify's Traefik (4.5); cancellation during prompt processing
  (4.4); Coolify honoring compose limits, cpusets, `shm_size`, `depends_on` conditions and
  one-shots (A2, A3).
- The 3B generator may miss the 15 s TTFT target on 3 AVX2 cores. The fallback rule is in
  3.4 and ADR-028.
- The box is nearly full. Any future project on the same VPS has est. 1 to 2 GB to share.

### 10.3 Over-engineered or removable
- Torch, the reranker and granite vectors in production: removed (they stay offline).
- Eval libraries in the serving image: split into `ml-serve` and `ml-cli`.
- In-memory rate limiting and queueing (ADR-018) is the right size. No Valkey, no job
  queue, no Kubernetes; a 7.7 GB box rules them out anyway. The versioned-schema release
  mechanism is the one new moving part. It is justified by the "update without downtime"
  requirement and costs one CLI command plus two role settings.

---

## 11. Deliberate simplifications (and the production version)

| Simplified here | Production version |
|---|---|
| Single node, one replica per service | at least two nodes, replicated Postgres |
| In-memory limiter and queue | Valkey-backed limiter and queue, several api replicas |
| Reranker offline only | reranker service on its own cores, or a GPU |
| A 3B (or smaller) CPU generator | GPU inference tier with a larger model |
| Releases imported by hand | pipeline-triggered import with an approval gate |
| Bundles instead of continuous backups | PITR (WAL archiving) |
| Logs and stored timings only | Prometheus + Grafana + alerts, SLOs (sre agent). On this box a metrics stack would cost est. 0.3 to 0.5 GB, so it stays out of committed scope |

---

## 12. Trade-offs (summary; full records in decisions.md)

| Choice | Alternative that lost | Why it lost | ADR |
|---|---|---|---|
| Design for a fixed 4 vCPU / 7.7 GB / no-swap envelope | assume an upgrade later | Hamza confirmed there is none | 019 |
| cpuset split (llm 1-3, rest on 0), explicit threads, `--no-mmap`, limits summing to 4.75 GB, swapfile recommended | runtime defaults, mmap | defaults use every core; mmap degrades silently under pressure | 020 |
| Admission control, retrieval before the slot, 429/503 with Retry-After, per-IP in-flight 1 | slot first, fixed queue only | slower perceived latency, one client can fill the queue | 021 |
| COPY bundle into a versioned schema + role `search_path` swap | pg_dump/restore over live; re-ingest on the VPS | downtime or restarts; re-ingest burns hours of VPS CPU and serves vectors that were not evaluated | 022 |
| Build in GitHub Actions, push to GHCR | build on the VPS | OOM risk on a 7.7 GB box with no swap | 023 |
| Postgres as a compose service | Coolify standalone DB resource | flags, `shm_size`, limits and ordering must be versioned; bundles replace Coolify's backups | 024 |
| ml model baked in, GGUF in a volume via a one-shot | both baked; both downloaded at boot | 2 GB layer churn vs network on the search path's restart | 025 |
| k_gen 3, 768-token passage budget, ctx 1536, ask k <= 5 | k up to 10, ctx 4096 | latency, slot hold time and KV memory grow with prompt tokens | 026 |
| ONNX Runtime fp32 for bge in serving and ingest; reranker and torch offline only | torch + sentence-transformers live; int8 ONNX reranker live | est. 1 to 1.4 GB more RAM and seconds of CPU per rerank on a box with neither to spare | 027 |
| Generator: granite-4.0-micro Q4_K_M if it meets the memory and TTFT rules, else a ~1 to 1.7B Apache-2.0 model | always 3B; always 1B | 3B gives better answers if it fits; 1B is the measured escape hatch | 028 |
| Migrations by a one-shot, read-only runtime roles | `ml` migrates at startup | DDL credentials in the serving process | 015 (amended) |

---

## 13. Assumptions and open questions

Known facts (no longer open): VPS = 4 vCPU EPYC-Milan, AVX2 without AVX-512,
7.7 GB RAM, ~5.5 GB available to this stack, no swap, no upgrade ever.

Assumptions (verify, mostly in M5; each has a fallback):
- A1: the upstream llama.cpp CPU image picks its AVX2 backend at runtime on this CPU
  (`system_info` line). Fallback: build llama-server in CI with AVX2 flags.
- A2: Coolify's compose build pack applies `mem_limit`, `memswap_limit`, `cpuset`, `cpus`,
  `shm_size`, `oom_score_adj` and `depends_on` conditions. Fallback: Coolify's resource
  limit fields; llama.cpp `--cpu-range` for pinning; an entrypoint wait loop for ordering.
- A3: one-shot services (migrate, llm-init, ops) can run through Coolify. Fallback: a
  temporary service added for the deploy that needs it.
- A4: Traefik does not buffer `text/event-stream`. Fallback: turn off gzip for the resource.
- A5: free disk at least ~10 GB: images est. ~2 to 3 GB, GGUF 2.1 GB, two releases est.
  up to 1.6 GB, a 2 GB swapfile, WAL.
- A6: traffic as in 1.2.
- A7: the "used 1,906 MB" figure already includes everything else that runs permanently
  on the VPS.

Open questions for Hamza (only those that cannot be defaulted):
1. **Does the 1,906 MB "used" include every other app that stays on this VPS (the portfolio
   site, other demos)? Will other projects be deployed next to this one later?** This stack
   takes ~4.75 GB of limits. The remaining est. 1 to 2 GB has to cover all future projects,
   or this project switches to the smaller generator (ADR-028) to leave room.
2. **May a 2 GB swapfile with `vm.swappiness=10` be added on the VPS?** Recommended as a
   safety net, not as capacity (3.5). It is a host change, so it is your decision.
3. Free disk on the VPS (`df -h`), to confirm A5.

## 14. Measurements to take (feeds `lessons.md`)

- M2: table and index sizes; HNSW build time and memory at `maintenance_work_mem` 192 MB;
  embedding time on dev (ONNX bge vs torch granite); `n_tokens_gen` distribution;
  truncation counts; ONNX vs torch parity.
- M3: rerank latency per pair count (dev); full rerank eval run time.
- M4 (dev, with the VPS memory limits and `--cpuset-cpus` applied to mimic the box):
  llama-server startup log (KV and compute buffers), peak RSS per container, TTFT, pp and
  tg at k_gen 3 and 5, cancellation, SSE through web. First check of the ADR-028 rule.
- M5 (VPS): llama-bench sweep (`-t 2,3`; pinned vs unpinned `-tb 3/4`); `docker stats`
  and `free -m` under load; `vmstat` (steal, swap traffic); search latency per config;
  ask TTFT at k_gen 3 and 5 with and without a parallel search load; bundle import time
  and restore drill. Final ADR-028 decision.
- M7 (dev, then VPS): Wikipedia call latency p50/p95 and error rate (live, dated);
  fallback prompt tokens, TTFT and wall time at the 512-token web budget; wiki-egress
  memory; trigger false-trigger rate on the served `full` corpus.

---

## 15. M7: live Wikipedia fallback (design delta, architect 2026-12-12)

Decision: ADR-045 (Proposed). Milestone and acceptance criteria: plan.md section 13, M7.
Nothing in this section is measured; measured inputs are cited with their source.

### 15.1 Scope
- In: free-text asks; en.wikipedia.org only; one search request per fallback ask; offer
  mode (button) first; replayable eval.
- Out: any other host or search engine; following links from Wikipedia; storing
  Wikipedia text in Postgres; dataset questions; an LLM query rewrite (it would cost a
  generation, est. seconds at the measured 10.8 tok/s).

### 15.2 Flow and SSE events (offer mode)

```mermaid
sequenceDiagram
  participant B as Browser
  participant A as api
  participant M as ml-serve
  participant X as wiki-egress (nginx)
  participant WP as en.wikipedia.org
  participant L as llm
  B->>A: POST /api/ask {question, config} (corpus ask, unchanged path)
  A-->>B: accepted, retrieval, queued, token..., done {answer, citations, fallback {eligible, reasons}}
  Note over B: eligible: UI shows "Search live Wikipedia" + privacy note
  B->>A: POST /api/ask {question, config, source: "wikipedia"} (after the click)
  A->>A: admission (rate, in flight, daily caps, wiki caps)
  A-->>B: accepted {source: wikipedia}
  A->>M: POST /retrieve (top-1 corpus passage, only if the ablation keeps it)
  A-->>B: web_search {state: searching}
  A->>X: GET /w/api.php (fixed params, 3 s deadline)
  X->>WP: HTTPS, fixed User-Agent, no client headers
  WP-->>X: JSON (search + intro extracts + revision ids)
  X-->>A: JSON (size-capped)
  alt timeout, 5xx, 429, breaker open, malformed
    A-->>B: web_search {state: unavailable, code}, done {outcome: web_unavailable}
  else zero pages
    A-->>B: web_search {state: none}, done {outcome: web_no_results}
  else pages
    A-->>B: web_search {state: found, n, ms}, web_passages [{ref W1.., title, url, revid}]
    A->>L: lane G, same prompt builder and schema, web budget 512
    A-->>B: token..., done {outcome: answered, citations, attribution}
  end
```

- Owner: **api**. It already owns prompt building, the sanitizer, the token budget,
  admission and generation (ADR-001), and the eval reaches it through `/internal/answer`,
  so one implementation is measured and served. ml-serve stays retrieval-only.
- The web fetch runs before lane G, like retrieval, so the generation slot is never held
  while waiting for Wikipedia.
- New event names (`web_search`, `web_passages`) go through the single JSON SSE writer
  (XSS-3); unknown events are ignored by old clients.
- `done.fallback` appears only on free-text corpus asks; dataset questions never get it.
- Auto mode (only if M7.3 and Hamza approve): pre-generation reasons (`low_relevance`,
  `low_score`, `recency_cue`) go straight to the web path in the same stream (one
  generation); post-generation reasons (`abstained`, `no_citations`) would need a second
  generation and count twice. Not built in M7 unless approved.

### 15.3 Network: why a separate egress proxy

| Option | Pros | Cons |
|---|---|---|
| A. `api` joins the `egress` network, base URL fixed in code | no new container | `api` holds the db and llm credentials and today has no route to the internet; a compromised `api` could reach any host |
| **B. `wiki-egress`: nginx reverse proxy on `backend` + `egress`, upstream fixed in a committed config** (proposed) | `api` stays on the internal network; the only reachable outside host is en.wikipedia.org, enforced outside the app; User-Agent and header stripping in one file | one more small container (est. 32 MB limit, 0.25 CPU) and an image to pin and scan |
| C. Forward proxy with an allowlist (e.g. Squid, GPL-2.0) | standard egress pattern | more config, CONNECT tunnels, heavier than needed for one host |

nginx rules for B (to verify against the pinned nginx at build): unprivileged image pinned
by digest, read-only rootfs, `cap_drop: ALL`; one `location = /w/api.php`, GET only, and
`action=query` required, everything else 403; `proxy_pass https://en.wikipedia.org` with
`proxy_ssl_verify on`, `proxy_ssl_server_name on`, the system CA bundle; `resolver
127.0.0.11 ipv6=off` (the VPS has no IPv6); `proxy_set_header` for `User-Agent` and
`Accept-Encoding: gzip`, and every client header cleared (`X-Forwarded-*`, `X-Client-IP`,
`Cookie`); no redirects followed (`proxy_redirect off`; a 3xx is a failure in `api`);
`access_log off` and `error_log stderr crit`, because the query string holds the
question (PRIV-1). No `traefik.*` labels, no ports, no domain.

### 15.4 The Wikipedia request

One GET per fallback ask (parameter names to verify against the live API docs at build):
`action=query&format=json&formatversion=2&generator=search&gsrsearch=<sanitized
question>&gsrnamespace=0&gsrlimit=3&prop=extracts|info&exintro=1&explaintext=1&exlimit=3&inprop=url&redirects=1`.
- `api` builds the query string from constants plus the sanitized question (the EXP-10
  pattern: no client field reaches the request).
- Parsing: strict schema; pages ordered by the search index; titles <= 256 characters;
  extracts plain text, NFKC, then the existing sanitizer (special tokens, header
  pattern, bidi and zero-width characters); response body read up to 256 KB, then abort.
- Passages: the first 2 non-empty extracts, each cut at a sentence boundary to at most
  256 generator tokens and together to the 512-token web budget, counted with
  `/tokenize` through the existing `fitPassages` (exact, ADR-026, DOS-15).
- Links shown to the user are built by `api` as
  `https://en.wikipedia.org/w/index.php?title=<encoded title>&oldid=<revid>`, never taken
  from the response, so a link can only point to the fixed host.
- The first query version is the raw sanitized question. If M7.3 measures a low "gold
  answer in an extract" rate, the next candidate is a fixed keyword query (question words
  removed), measured the same way.

### 15.5 Budget and timeouts

| Item | Value | Basis |
|---|---|---|
| Web passage budget | 512 generator tokens, max 2 extracts | k_gen 5 prompts measured p50 642 prompt tokens, TTFT p50 8.4 s (dev, VPS limits); a 512 web budget gives a prompt of about that size (est.) |
| Corpus top-1 in a fallback prompt | only if the M7.3 ablation keeps it, and only within the same 512 | adds up to 256 tokens otherwise (est. +3 s at 78 tok/s) |
| api to wiki-egress | connect 0.5 s, whole response 3 s | target; measured in M7.2 (dev) and M7.6 (VPS) |
| nginx to Wikipedia | connect 2 s, read 3 s | inside the api deadline |
| Retries | none | one search per ask; the user can retry |
| Whole ask | 120 s, unchanged | |
| Lane G | unchanged (1 slot, queue 3, 45 s) | the web fetch is outside it |

VPS rule (M7.6): if fallback TTFT p50 on the VPS exceeds 15 s (ADR-028 target), lower the
web budget to one extract and re-measure.

### 15.6 Caps, cache, breaker, failure modes
- Serial requests to Wikipedia (one in flight, global), as Wikimedia's API etiquette asks;
  a waiting fallback gives up after 2 s with `web_busy`.
- Caps in memory (ADR-018): per-minute global, per-IP daily and global daily fallback
  caps, values from M7.0 and Hamza; a fallback ask also counts against the existing
  generation caps (per-IP 20/day, global 500/day) when it reaches the slot.
- Cache: in-memory LRU in `api`, key sha256(normalized question + query version), value
  = parsed extracts and revision ids, max 200 entries, TTL 6 h (choices, not
  measurements). Not Valkey (one api instance, ADR-018), not Postgres (it would persist
  topic data from free-text questions, against "question text is not stored").
- Breaker (same small class as the llm one): open 60 s after 3 consecutive failures
  (connect error, timeout, 5xx, malformed body); a 429 or 503 with Retry-After opens it
  for that long, at most 10 min. Breaker state never affects corpus asks.
- Wikipedia down: corpus asks are unchanged; the offer still shows; the fallback ends
  with `web_unavailable` within about 3 s and costs no generation.

### 15.7 Record and replay (eval and CI)
- `WIKI_MODE=live|record|replay|off`. `record` and `replay` only start with
  `INTERNAL_ROUTES_ENABLED=true` (eval compose); prod refuses them at startup.
- Cassette key = sha256 of the canonical request (path + sorted parameters + query
  version). Value = status, body, recording date. Files in
  `eval/cassettes/wiki/<set>/` with an `ATTRIBUTION.md` (CC BY-SA 4.0, Wikipedia
  contributors, recording date). Questions in cassettes are eval questions, never
  visitors'.
- Replay miss = error `cassette_miss`, never a live call. CI uses replay and a fake wiki
  server only.
- Stored fallback runs record the cassette set sha256, query version, trigger rule
  version and web budget next to the existing EXP-11 fields.

### 15.8 Privacy and attribution
- What leaves the server: the sanitized question text, to the Wikimedia Foundation,
  from the VPS IP. The visitor's IP and headers are not forwarded. In offer mode only
  after the click. README and the UI note say so.
- Logs: `api` logs `wiki_search {status, ms, n_pages, cache_hit}` only; never titles,
  extracts or the question (PRIV-4 extended). `request_timing` gets `wiki_ms` and
  `outcome`, no text.
- Attribution under every web passage: title, revision permalink, "Wikipedia
  contributors", "CC BY-SA 4.0" with a license link, and "excerpt, shortened" (the text is
  cut). The answer block says "generated from live Wikipedia excerpts".

### 15.9 Verify list for M7 (record results in `lessons.md`)
- W1: Wikimedia User-Agent policy and any rate limits for anonymous API clients, as of
  the build date.
- W2: the parameters in 15.4 (TextExtracts with `generator=search`, `exlimit`, ordering
  field, `lastrevid` in `prop=info`).
- W3: nginx behavior in 15.3 at the pinned version (TLS verification with a variable
  upstream, `ipv6=off`, what `error_log crit` can print).
