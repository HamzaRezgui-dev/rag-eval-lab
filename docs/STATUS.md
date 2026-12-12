# STATUS: rag-eval-lab

**Last updated**: 2026-12-12 (handoff written at the end of the build session that ran 2026-12-05 to 2026-12-12)

**Current stage**: build, milestone 4 of 6 (M1 to M3 done and pushed; M4 in progress, partly uncommitted)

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
  - 3 local commits not pushed yet: `3dc5b27`, `ff26d7c`, `77f64f5` (plus this handoff commit).

## Next
1. **Resume the backend-dev** on the M4 live generation path. Its work stopped mid-way when
   the session ended. Uncommitted, untested work is in the tree:
   - modified: `apps/api/{eslint.config.mjs,openapi.json,src/app.module.ts,src/common/api-docs.ts,src/config.ts,src/health/health.controller.ts,src/openapi.spec.ts,src/search/ml.client.ts}`, `docker-compose.yml`
   - new: `apps/llm/{Dockerfile,entrypoint.sh}`, `apps/api/src/ask/*` (admission, lane, breaker,
     budget/caps, prompt, sanitize, special tokens, SSE writer, llm client, output parsing,
     relevance gate, internal controller), `apps/api/test/{ask.e2e-spec.ts,ask-helpers.ts,fake-llama.ts}`,
     `apps/api/scripts/gen-special-tokens.mjs`
   - a throwaway container `rag-eval-lab-m4-llm-1` (compose project `rag-eval-lab-m4`) may still be running.
   The brief: build the llm service + `/api/ask` SSE + web `/api/ask` proxy route to
   satisfy `docs/threat-model.md` section 13, then measure the ADR-028 rule on the dev
   machine (llm peak RSS with VPS limits, flat memory over 40 asks, TTFT and tok/s at
   k_gen 3). Stop and report if ADR-028 fails before switching models.
2. Then **data-engineer**:
   - HHEM own loader without remote code (pins incl. flan-t5-base; parity fixture);
   - gen eval on gen200 (EM, F1, HHEM, citation precision/recall, compliance) at k_gen 3 and 5;
   - measure and set the relevance-gate threshold (no gen200 question below it).
3. Then **frontend-dev**: ask UI with streaming answer, citations linking to passages,
   timing panel from llama.cpp timings, plain-text rendering (XSS-3/4), "no confident
   answer" style. Also the README note on WSLENV/SERVE_SUBSET.
4. Then **devops** (CI: llm image Trivy scan, fake-llm e2e), **test-engineer**, **e2e-tester**
   (Playwright "ask and see citations"), **reviewer**. Ask Hamza before pushing.
5. After M4: M5 deploy (Hamza adds the 2 GB swapfile first, deploys himself on Coolify),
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
- None waiting on Hamza right now. Upcoming: approval to push M4; deploy timing for M5.
- Still unconfirmed:
  - Traefik log retention on the VPS (needed for the README privacy note);
  - whether other projects will share the VPS (ADR-028 switch rule covers it).

## Known issues
- M4 code above is uncommitted and untested (session ended mid-work).
- Local dev on WSL: `docker` is often missing in the agent shell; use `docker.exe`. Env vars
  exported in WSL do not reach `docker.exe` unless listed in `WSLENV`. Hamza put
  `SERVE_SUBSET=dev2000` in his `.env`. Agents cannot edit `.env.example` (permission rule):
  the README must tell users to add `SERVE_SUBSET`.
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
- **Not measured yet**: anything for generation (llm memory, TTFT, gen200 EM/F1/HHEM); anything on the VPS.
