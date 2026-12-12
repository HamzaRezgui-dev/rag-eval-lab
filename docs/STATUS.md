# STATUS: rag-eval-lab

**Last updated**: 2026-12-12 (backend-dev: M4 generation path committed and measured on the dev machine)

**Current stage**: build, milestone 4 of 6 (M1 to M3 done and pushed; M4 backend and web proxy done, gen eval and UI next)

## Done
- **Design** (approved 2026-12-05): `docs/plan.md` (milestones M1 to M6 in section 13),
  `docs/system-design.md`, `docs/decisions.md` (ADR-001 to ADR-039 plus amendments),
  `docs/threat-model.md` (M4 update: section 6.9, sections 12 and 13), `docs/oss-bom.md`.
- **M1** (pushed): compose stack (db pgvector, migrate dbmate, ops ingest, ml-serve FastAPI,
  api NestJS, web Next.js), HotpotQA `ci` fixture, Postgres FTS search, hardening (roles,
  read-only fs, only web publishes 127.0.0.1:3000), CI `.github/workflows/ci.yml`.
- **M2** (pushed): pinned HF downloads (`apps/ml/src/rag_eval_ml/pins.py`, `hub.py`), dev2000/full
  ingest, bge-small ONNX + granite torch embedders, HNSW via SECURITY DEFINER, own metrics +
  ranx cross-check, `eval_run`/`eval_result`, CLI `ml eval ...`, reports in `eval/reports/dev2000/`.
- **M3** (pushed at `0458657`, CI green incl. eval gate 4/4 identical on runners):
  explicit served corpus (`SERVE_SUBSET`, ADR-036), live dense + hybrid RRF
  (`apps/ml/src/rag_eval_ml/retrieval/{corpus,fusion,hybrid}.py`), per-config health states
  (422 permanent vs 503 transient), offline reranker N=20 (ADR-039, `rerank.py`), eval gate
  (`eval/gate.py`, `eval/baselines/ci.json`, `.github/workflows/eval-gate.yml`),
  `/api/runs*` (`apps/api/src/runs/`), Eval lab UI (`apps/web/components/eval/`),
  Playwright real-data journeys + axe (`e2e/tests/`), screenshots in `e2e/screenshots/`.
- **M4 so far**:
  - threat model update committed (`3dc5b27`);
  - Hamza's 4 answers recorded (`ff26d7c`, `docs/decisions.md` "Hamza's answers (2026-12-10)");
  - GGUF pin + `fetch --what gen` committed (`77f64f5`).
  - backend-dev (2026-12-12), all local, not pushed:
    - `llm` thin llama-server b13119 image + `llm`/`llm-init` services, compose check
      `.github/scripts/check-compose-llm.mjs` in CI and `make lint` (ADR-040);
    - `/api/ask` SSE and `/internal/answer` in `apps/api/src/ask/` (ADR-041, ADR-042);
    - web proxy streams `POST /api/ask` (5 s to headers, 125 s cap, abort forwarded);
    - real-model scripts `apps/api/scripts/{measure-ask.mjs,real-llm-check.cjs}` and the
      dev reports in `eval/reports/ci/llm/`;
    - ADR-028 dev part measured: **pass** (see "Measured results").
  - Threat model section 13 status: done except HHEM (data-engineer), the Playwright XSS
    fixtures and the "not supported" rendering (frontend-dev, e2e-tester), Trivy on the llm
    image (devops), and gen runs storing every versioning field (data-engineer via
    `/internal/answer`, which returns promptVersion and llamaBuild; GGUF sha256, image
    digest and flags come from ml-cli's pins).

## Next
1. **data-engineer**:
   - HHEM own loader without remote code (pins incl. flan-t5-base; parity fixture);
   - gen eval on gen200 (EM, F1, HHEM, citation precision/recall, compliance) at k_gen 3 and 5;
   - measure and set the relevance-gate threshold (no gen200 question below it);
   - the generation run goes through `/internal/answer` (needs `INTERNAL_ROUTES_ENABLED=true`
     and a 32+ char `INTERNAL_TOKEN` on the api, dev stack only; caps skipped, lane G
     shared, ADR-041). At the measured dev speed (about 6 s per ask at k_gen 3) gen200 x 2
     values of k_gen is roughly 45 to 60 min of generation.
   - DOS-13 (4): stored gen200 answers shown when the daily budget is reached (ADR-042).
2. Then **frontend-dev**: ask UI with streaming answer, citations linking to passages,
   timing panel from llama.cpp timings, plain-text rendering (XSS-3/4), "no confident
   answer" style; `citations: []` renders as "not supported by the shown passages" (PI-6:
   a real injected marker answer with no citations was observed). The web proxy route
   is done.
3. Then **devops** (CI: llm image build + Trivy scan, fake-llm e2e through web; the compose
   check step is already in ci.yml), **test-engineer**, **e2e-tester** (Playwright "ask and
   see citations"), **reviewer**. Ask Hamza before pushing.
4. After M4: M5 deploy (Hamza adds the 2 GB swapfile first, deploys himself on Coolify),
   M6 multi-hop fix, then harden (security audit, sre) and the writer step.

## Decisions made (by Hamza in conversation)
- Variant A (HotpotQA), project folder `projects/rag-eval-lab/` (2026-12-05).
- VPS stays 4 vCPU / 7.7 GB; 2 GB swapfile (swappiness 10) added by Hamza before M5.
- No IPv6; Coolify and GitHub 2FA on; HSTS without includeSubDomains; SSH via Tailscale only (threat-model "Answers from Hamza").
- Dependabot: majors ignored, minor/patch grouped; Python bumps manual via `make lock`.
- M3: dense is the default live search (ADR-009 amendment); reranker sweep reduced to
  N in {10, 20} on a 500-question sample (ADR-039); quality gate not yet a required
  check (only matters if PRs are used; branch protection is Hamza's setting).
- M4 (2026-12-10, `docs/decisions.md` "Hamza's answers"):
  - HHEM own loader without remote code;
  - llm `oom_score_adj` 0;
  - relevance gate for free-text asks;
  - per-IP cap of 20 generations per day (global 500/day).
- Working rules:
  - never push or deploy without asking;
  - no Claude or AI attribution in commits or PRs, ever;
  - commit author is Hamza's normal email;
  - never read or write `.env*`;
  - never invent metrics;
  - edits shown as VS Code diffs: use Edit/Write, not shell edits, for project files.

## Open questions
- For Hamza (not blocking the next agents):
  - add `LLM_API_KEY` (32+ random characters) and `SERVE_SUBSET` to `.env.example`, and a
    key to his own `.env` if he wants Ask in his local stack;
  - upcoming: approval to push M4 (the local commits since `0458657`); deploy timing for M5.
- For the security audit: ADR-041 skips the daily caps on `/internal/answer`, which differs
  from the wording of threat model EXP-11.
- Still unconfirmed:
  - Traefik log retention on the VPS (needed for the README privacy note);
  - whether other projects will share the VPS (ADR-028 switch rule covers it).

## Known issues
- `.env.example` lacks `SERVE_SUBSET` and (new in M4) `LLM_API_KEY`; agents cannot edit it
  (permission rule). README "Run it locally" now tells users to add both by hand. Hamza's
  `.env` has no `LLM_API_KEY` yet, so Ask stays off in his default stack (503) until he adds
  one. Optional api settings with defaults in `apps/api/src/config.ts` (`ASK_*`, `LLM_*`,
  `RELEVANCE_GATE`, `INTERNAL_*`) are not passed through compose yet.
- Local dev on WSL: `docker` is often missing in the agent shell; use `docker.exe`. Env vars
  exported in WSL do not reach `docker.exe` unless listed in `WSLENV`. Hamza put
  `SERVE_SUBSET=dev2000` in his `.env`.
- api e2e flake, not identified: 1 run of 6 on 2026-12-12 had 3 failures (right after a
  `docker compose down`; test names not captured), 5 runs clean, including one with all
  16 threads busy. The ask e2e tests use short real timers (`testConfig` in
  `test/ask-helpers.ts`); test-engineer to look for the culprit (e.g. `--runInBand`
  repeats, logs kept on failure).
- Throwaway compose project `rag-eval-lab-m4` (images `rag-eval-lab-m4/*:dev`, volumes
  `rag-eval-lab-m4_{gguf,models,pgdata}`) is stopped but its volumes are kept: the `gguf`
  volume holds the verified 2.1 GB GGUF, so the next agent need not download it again.
  `docker volume rm` them when no longer needed.
- Writing ml-cli reports into `eval/reports` from Hamza's default project failed with
  PermissionError (CLI_UID/CLI_GID did not reach docker.exe); use `--report-dir /tmp/eval-reports` or WSLENV.
- Docker Desktop stops when the PC restarts or sleeps: ask Hamza to start it (agents must not).
- HotpotQA titles with HTML entities (e.g. `&quot;`) render literally (ingest decision, open).
- The HNSW rebuild tolerance and gate are calibrated; reranking dense's own top 20 and N=50 are not measured (ADR-039 next experiments).
- Hamza's local stack (`rag-eval-lab` project, volume `rag-eval-lab_pgdata`) holds ci + dev2000
  corpora with bge vectors and 3 dev2000 eval runs; do not touch it.

## How to run
```sh
# in projects/rag-eval-lab; .env must set the role passwords and SERVE_SUBSET (ci or dev2000)
docker compose up --build -d --wait
docker compose --profile tools run --rm fetch --what bge            # dense/hybrid need bge
docker compose run --rm --no-deps ops ingest --subset ci            # or ml-cli ingest --subset dev2000
docker compose --profile tools run --rm --no-deps ml-cli embed --embedder bge --subset ci
open http://localhost:3000
make health
make test-ml test-api test-web test-api-int      # tests (throwaway projects for ml)
make lint
docker compose --profile tools run --rm --no-deps ml-cli eval gate --baseline /app/eval/baselines/ci.json
```
- ml-cli needs `CODE_VERSION`, `CLI_UID`, `CLI_GID`; on WSL with docker.exe, export them and list them in `WSLENV`.
- Full dev2000 path: README "Dense retrieval and eval" and "M3 retrieval" sections.

## Measured results so far (real runs)
- **dev2000** (2,000 questions; dev machine AMD Ryzen 7 7700; `eval/reports/dev2000/summary.md`):

  | config | hit@10 | both_hit@10 | MRR | nDCG@10 |
  |---|---|---|---|---|
  | fts | 0.4665 | 0.098 | 0.2127 | 0.181 |
  | dense:bge (HNSW ef 200) | 0.985 | 0.731 | 0.9214 | 0.8193 |
  | dense:granite (HNSW) | 0.989 | 0.7515 | 0.9251 | 0.8227 |
  | hybrid RRF | 0.9605 | 0.581 | 0.6815 | 0.6145 |

  Bridge questions are the weak spot: dense both_hit@5 is 0.5576 (bridge) vs 0.9726 (comparison).
- **Reranker** (500-question sample, seed `rag-eval-lab-v1:sample`; `eval/reports/dev2000/sample500/`, ADR-039):
  - hybrid_rerank N=20 both_hit@2 0.566, both_hit@5 0.704, MRR 0.959, vs dense:bge 0.446 / 0.642 / 0.929;
  - paired sign test vs dense HNSW: both_hit@2 80/20 (p 1.1e-9), both_hit@10 14/8 (p 0.29, not significant).
  - Rerank cost about 5 s per question on 16 threads (4.0 pairs/s); offline only.
- **ANN vs exact** (ADR-035):
  - overlap@10 at ef 200: 0.9956 (bge), 0.9968 (granite);
  - p50 query time: about 3 ms HNSW vs 28.7 ms exact.
- **ml-serve live** (`eval/reports/dev2000/serve-memory.json`):
  - memory: cgroup peak 474 MiB of 512 (about 209 MiB of it reclaimable page cache), anon 247 MiB, peak RSS 297 MiB;
  - p50 latency: dense 18.3 ms, fts 99.5 ms, hybrid 119.5 ms.
- **CI on GitHub** (run 48631426672):
  - ci.yml wall time about 7 min (e2e 420 s);
  - eval gate 165 to 245 s per runner, 36/36 metrics identical on Intel Xeon 6975P-C and AMD EPYC 9V74 runners.
- **llm on the dev machine with VPS limits** (2026-12-12, `eval/reports/ci/llm/`; mem 3g no
  swap, cpuset 1-3, `-t 3 -tb 3`, dense k_gen 3, ci corpus, 1 warm-up + 40 asks through web):
  - ADR-028 peak RSS rule: VmHWM 2.343 GB <= 2.9 GB, **pass**;
  - DOS-11: anon +18.2 MiB over 40 asks, no OOM kill, no restart, **pass**; cgroup
    memory.current sat at 3 GiB from GGUF page cache (reclaimable; 2.33 GiB peak in a
    container that did not read the file itself);
  - TTFT p50 4.66 s (p95 7.19 s); prompt 78.1 tok/s (p50 366 uncached tokens); generation
    10.8 tok/s (p50 17 tokens); whole ask at the client p50 6.2 s; 40/40 answered;
  - cpuset 2,4,6 (three physical cores) instead of 1-3: no material difference;
  - disconnect frees the slot after 3.9 to 5.5 s during prompt processing, 64 ms during
    generation; longest allowed ask 860 prompt tokens (exact, = llama prompt_n + cache_n);
    golden prompt byte-identical; marker ask: 0 log hits in 7 containers.
- **Not measured yet**: gen200 EM/F1/HHEM; anything on the VPS (incl. the ADR-028 `free -m`
  and VPS-TTFT parts).
