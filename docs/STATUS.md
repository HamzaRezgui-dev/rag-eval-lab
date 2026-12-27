# STATUS: rag-eval-lab

**Last updated**: 2026-12-27 (web redesign part 1 reviewed and fixed; see "Next"). Before that,
2026-12-26 (M5 review done, first deploy, data live). Before that, 2026-12-23 (M5 devops: audit fixes M-1, M-2, L-1, L-2, I-3 and dev2000 in
production, local commits; see "Next". Before that, 2026-12-22, M5 data-engineer step done locally: release bundle
export/import, ADR-022 accepted with an amendment, ADR-051; see "Next" item M5
data-engineer. Before that, 2026-12-13, M5 devops step done locally: GHCR publish job, `docker-compose.prod.yml`, `docs/deploy.md`, smoke/pin/vps-check scripts, ADR-050; earlier the same day test-engineer: review S4, lane G on `/internal/answer`; reviewer re-check: no blockers, its S1 and nits fixed by backend-dev. Before that, 2026-12-12: backend-dev review fixes, ADR-048, ADR-049; devops orjson waiver, ADR-047)

**Current stage**: M5 deploy: devops, bundles, the security audit (`docs/security-report.md`)
and its fixes, sre tools and the final review are done; **Hamza deploys next** (`docs/deploy.md`). (Before: M1 to M3 done and pushed; M4 built, reviewed at `6b5dd0b`, review fixes **pushed** up to `3c20721` with CI and eval gate green (runs 49032693229, 49032693245); all pushed at `b639b30`, CI green; **M4 closed 2026-12-13, M5 next**)

> Resume check 2026-12-24: everything up to `9d5f7a5` was pushed on 2026-12-23, so items below
> marked "local, not pushed" up to that commit are in fact pushed. CI run 51447074723 is green
> on all 9 jobs, including the first `publish` run (artifact `prod-images`), and the eval gate
> is green. Rerun locally: api 470 unit + 171 e2e, web 495, ml 1055 passed / 26 skipped,
> scripts 33. No reviewer pass on the M5 commits was recorded before the push; it runs now on
> `b639b30..9d5f7a5`, in parallel with the sre step. Hamza approved pushing as we go
> (2026-12-24); the deploy itself stays with him.

> Resume check 2026-12-13: STATUS said the M4 commits were local, but `origin/main` was already
> at `3c20721` (Hamza pushed them on 2026-12-12). Items below marked "local, not pushed" up to
> `3c20721` are in fact pushed. api 470 unit + 163 e2e and web 477 matched; ml not run (Docker off).

## Done
- **Design** (approved 2026-12-05): `docs/plan.md` (milestones M1 to M6 in section 13),
  `docs/system-design.md`, `docs/decisions.md` (ADR-001 to ADR-044 plus amendments),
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
  - data-engineer (2026-12-12), all local, not pushed:
    - HHEM-2.1-Open through our own loader, no remote code (`apps/ml/src/rag_eval_ml/hhem.py`,
      pins for HHEM and flan-t5-base, parity fixture `apps/ml/tests/data/hhem_parity.json`,
      ADR-043); CI ml-cli job now fetches `bge hhem flan-t5-base` (about 700 MB cached);
    - `ml eval generation` (gen200 through `/internal/answer`, resumable raw JSONL, then
      EM/F1/HHEM/citations/compliance into `eval_run` kind `generation`), `ml eval
      relevance`, `ml eval gen-summary`, `ml eval gen200-ids`; `eval/samples/gen200.txt`
      and `offtopic.txt`; `docker-compose.eval.yml` (the only place that enables the
      internal route);
    - stored runs and reports in `eval/reports/dev2000/gen200/`;
    - relevance gate measured and set (dense 0.60, fts 0.58, hybrid off; ADR-044 as
      amended 2026-12-12: one step of slack, first set at 0.61 / 0.59).
  - Threat model section 13 status: done, including the Playwright XSS fixtures
    (e2e-tester, `e2e/tests/ask-xss.spec.ts`).
    The "not supported" rendering is done (frontend-dev, component tests), and Trivy on the
    llm image is done (devops, ADR-046; it has not run on GitHub yet).
    HHEM (SC-14) is done; stored gen runs carry prompt version, llama build, GGUF sha256,
    llm and api image ids, k_gen and code version (EXP-11; the llm flags are referenced as
    "docker-compose.yml at code_version", not copied).

## Next
M5 (deploy). Order: devops (done) -> data-engineer bundle export/import (ADR-022, done) ->
security pre-deploy audit (done) -> sre measurement tools (done) -> review (done) -> **Hamza deploys**.

- **M5 sre: done (2026-12-24)** (`39677c2`, `5aeba4f`, `1d10bc7`, `4c6a001`; ADR-054): `make measure`,
  `make loadtest`, `scripts/vps-{watch,bench,search-load,slo}.sh`, `docs/runbook.md`, `docs/slo.md`,
  empty tables in `docs/vps-measurements.md`. No VPS number exists yet.
- **M5 review of `b639b30..97d2b38`: done (2026-12-26), no blockers.** An earlier pass (S2, N3, the CSP
  on 404 pages; fixed 2026-12-24) had not been recorded here. All 10 should-fix findings are fixed
  by the main session: bundle retries and pruning (ADR-051), measurement tools and bench (ADR-054),
  the CI non-root check, k6 repeats, the rollback command and `--no-deps` in deploy.md. The fixes
  themselves have tests but no second review.
  - Tests: api 470 unit + 171 e2e, web 501, scripts 61, ml 1083 passed / 26 skipped; lint clean.
  - Nits left open: `/_next/image` 404 page has no CSP; repeating `bundle activate rag` logs a
    switch that did not happen; activate and rollback do not compare the migration version; a killed
    `bundle fetch` leaves a `.part` file; `ready` releases that are never activated are never dropped.
- **First deploy: live since 2026-12-26** (pin `7cdf112`), swapfile set, no data yet.
- **Data release `data-r1` (dev2000): exported 2026-12-26**, sha256 in `releases/r1.sha256`. Source: a
  throwaway copy of the m4 database (the default local one lacks the generation runs, the m4 one
  the retrieval runs), with the four retrieval runs redone at `7cdf112`; scores match
  `eval/reports/dev2000/summary.md` (hybrid both_hit@10 0.5815 against 0.5810, the rest equal).
  Rehearsed on an empty stack: import 20.5 s, ANN overlap 0.99525, FTS replay 50/50, smoke green.
- **Data live on the VPS since 2026-12-26** (pin `7dd1900`): `data-r1` imported and active as `rag_r1` in
  27.14 s, ANN overlap 0.9954, FTS replay 50/50, `make smoke` 7/7 including one Ask. The one-shots
  run from Coolify's compose directory (assumption A3 holds; deploy.md 11.3).
- **For Hamza**: `docs/runbook.md` measurements on the VPS (one Ask had a TTFT of 12.0 s at the client;
  a single sample, not a result).
- **Web redesign, part 1: built 2026-12-26, reviewed and live 2026-12-27** (pin `8d168db`,
  deployed at `01fc093`; ADR-055): home
  page at `/`, search moved to `/search` (old links redirect), charts in the Eval lab, new look with
  dark mode, name "RAG Evaluation Lab" on the site.
  - Review: no blockers, 5 should-fix, all fixed by the main session (no second review): no claim
    about speed, newest run per method, a minimum gap for "made the results worse", e2e mocks that
    draw every chart, the home page step in deploy.md 11.3. Also: `make smoke` checks the pages
    `/`, `/search` and `/eval`, and the font licenses are served.
  - Tests: web 598, Playwright 62/62 (fresh images, fake llm, real ci runs), api 470 + 171 e2e,
    scripts 61 of 62 on WSL (the `env_file` test cannot pass with `docker.exe`: Linux path; it runs
    in CI). ml not run: no change in ml or db.
  - Nits left open: line ends in the cutoff chart show a value but no method name (legend, hover and
    the text list have it); README still shows the M1 screenshot and an M3 status line (writer step).
- **Auto-deploy works since 2026-12-27** (GitHub webhook, deploy.md step 10). Watch Paths in Coolify not
  confirmed: until then every push to `main` restarts the site, so docs commits wait.
- **Redesign part 2: built 2026-12-27** (ADR-055, "Part 2"):
  Search and Ask layouts; the subset menu offers dev2000 and full only. Web 609, Playwright 62/62.
  Reviewer pass 2026-12-27: no blockers, 4 should-fix and 5 nits, all fixed (verdict on stale results,
  search links of `full` runs, streaming text in yellow, a doc number).
- **`full` evaluated 2026-12-27** (bge and fts configs; lessons.md, `eval/reports/full/summary.md`). Bundle r2
  published as GitHub release `data-r2`: dev2000 served, runs of both; import rehearsed.
  Database: compose project `rag-eval-lab-r2` (template `rag` has both corpora).
- **Part 2 and `full` live since 2026-12-27** (pin `2f5159a`): `data-r2` imported and active as `rag_r2`
  in 44.58 s, ANN overlap 0.99495, FTS replay 50/50, ops peak 153 MB; live smoke 9/9 (no Ask).
- **Finishing (2026-12-27)**: live latency measured (`docs/vps-measurements.md`: Ask first token p50 8.1 s, dense
  search 51 ms); Hamza dropped the other VPS measurements (portfolio project). README rewritten, its details
  moved to `docs/evaluation.md`; `docs/case-study.md` written; tab icon added. `docs/interview-notes.md` is local
  only (`.git/info/exclude`). Web 608, Playwright 63/63.
- **Finished 2026-12-27**: README, case study and tab icon approved by Hamza, pushed and pinned (`8243028`).
- **Next, optional**: put the case study on hamzabuilds.dev; M6 (second search step); M7. CI goes red when
  the waivers expire on 2027-01-12.
- Dependabot PRs on 2026-12-26: 18 green; 14 and 16 fail in Playwright, 17 in api lint. Not looked into.

- **M5 frontend-dev, audit fixes: done (2026-12-23), local commits, not pushed** (`a5d35f5`,
  `f49f273`, `31f3841`, `558ee61`): H-1 (Next.js 16.5.2, HEAD on /api is 405), I-1 (CSP also
  with prefetch headers), and an old focus race in `AskApp` that failed Dependabot PR 18.
  Web 495 Vitest. Four Dependabot PRs fail CI (14, 16, 17, 18): the image scan fails on all
  (L-1); details in security-report.md section 4.
  - One run of the web suite in parallel with the api suites timed out on one Ask test (5 s
    limit); it passed in 3 runs alone and 1 under load. Probably load; watch for it in CI.
- **M5 data-engineer, audit fixes: done (2026-12-23), local commits, not pushed** (`675b011`,
  `8a9046d`, `8b3c875`, `01545a9`): the superuser has no network login on a fresh volume
  (M-1), with a test that needs the real password; I-4 comment. Hamza's existing local
  volumes keep the old password (init does not rerun).
- **M5 devops, audit fixes: done (2026-12-23), local commits, not pushed** (`b64e0bf`,
  `9be3ff0`, `ebceb0f`, `119f11a`, plus the docs commit; ADR-052, ADR-053, amendments to
  ADR-047 and ADR-050; lessons.md 2026-12-23; test-strategy.md "M5 deploy checks").
  - M-1 (compose part): placeholders for every unused secret, enforced by
    `check-compose-prod.mjs` with 18 tests. M-2: egress accepted (ADR-053), measured and
    reported as `warn` by `vps-check.sh`. L-1: pebble removed, dated waivers. L-2:
    deploy.md step 1 and checklist. I-3: `migrate` runs read-only. `SERVE_SUBSET: dev2000`.
  - verified: Coolify's rewrite simulated on a real engine; `make test-ml` 1055 passed / 26
    skipped; `make test-scripts` 33/33; both compose checks, actionlint and shellcheck
    clean; Trivy (CI script and policy) on all six images rebuilt at `119f11a` (web still on
    Next.js 16.5.0 there); the pip-audit CI step.
  - **unverified**: Coolify's real behaviour (its source was read, not the installed
    version); the changed jobs on GitHub.
  - **waivers expire 2027-01-12** (dbmate, Pillow, orjson): CI goes red then, or sooner if a
    waived ID gets a fix or disappears.
  - second release (`full`): embed and evaluate it, re-measure the gate (ADR-044), re-check
    the stored answers (ADR-048); steps in deploy.md 11.1.
- **M5 data-engineer, release bundles: done (2026-12-22), local commits, not pushed**
  (`51d230c` db, `c97bab2` ml, `18cb9d7` build, `e7f6e3e` deploy, `9f70572` ci, `b56e3f3`
  ml, plus the docs commit; ADR-022 Accepted with an amendment, ADR-051; lessons.md
  "release bundles: the design's ALTER ROLE needed a role nobody had"; test-strategy.md
  "M5 release bundles"; deploy.md step 11 and step 12 "Data release").
  - built: `ml bundle export | fetch | import | activate | rollback | status`
    (`apps/ml/src/rag_eval_ml/bundle/`); migration `20261222120000_release_schemas.sql`
    (`public.release`, append-only `public.release_event`, definer functions
    `release_create_schema`, `release_finish_schema`, `release_drop_schema`, all owned by
    rag_owner); `db/init/10-roles.sh`: NOLOGIN role `rag_release` owning
    `public.release_set_search_path` (the ALTER ROLE needs CREATEROLE + ADMIN, PG16+);
    `releases/` (committed sha256 values, baked into the ml image as RELEASES_DIR);
    prod compose: `bundle-fetch` one-shot (egress, no env) and `bundles` volume, ops mounts
    it read-only (check-compose-prod enforces it); dev compose: `./bundles` (git-ignored);
    CI e2e job: `.github/scripts/bundle-roundtrip.sh` as the last step.
  - schema layout: no migration of existing tables was needed. Dev and CI keep serving
    `rag`; production serves `rag_rN`, cloned from the empty template `rag`; api and
    ml-serve queries are unqualified already, and the two functions they call unqualified
    (`or_tsquery`, `embedding_index_name`) are copied into each release.
  - verified:
    - `make test-ml` 1054 passed / 26 skipped (was 963 / 26; +91 collected): 61 unit
      tests in `test_bundle_archive.py` (every DB-4 refusal, identifiers, fetch), 24
      integration tests in `test_bundle_roundtrip.py` (round trip on ci with synthetic
      vectors, failure paths leave no schema, rollback, prune, privileges), 5 in
      `test_m2_privileges.py` (the new definer functions, `rag_release`), 1 in the
      static SQL guard (the identifier builders); `make lint` exit 0; prod compose check passes and 6 new
      mutations each fail it; `make test-scripts` 15/15.
    - SQL layer tried by hand first on a throwaway database (create, foreign keys, HNSW,
      function copies, role switch, drop refused while active, rollback of all of it).
    - dev2000 measured (throwaway copy of the m4 database as the dev side, a fresh
      database as the VPS side): bundle 47.9 MB, export 9.4 s; import + verify + activate
      23.5 s (load 4.0, foreign keys + HNSW + ANALYZE 5.4, verify 13.6 of which ANN
      parity 6.4); ops peak 77 MB of 384; ANN parity mean overlap@10 0.99505 (min 0.5,
      88 of 2,000 below 1; a second import 0.9951); FTS replay 50/50 identical; dense,
      fts and hybrid then served through web from `rag_r1` without a restart, Eval lab
      listed the 4 shipped runs.
    - the CI round-trip script on a local ci stack (real bge, running services): 15 s;
      search served from `rag_rN` 3 s and 6 s after activation with the template
      emptied; re-import a no-op; rollback recorded.
  - **unverified**: `full` (not embedded or evaluated, so no full bundle can be built;
    est. about 170 MB with dev2000 as an extra corpus; I skipped it: embedding `full` is
    est. 0.5 to 1.5 h of dev-machine CPU plus the eval runs); the CI step on GitHub (wall
    time there, runner disk); `bundle-fetch` against a real GitHub Release (redirect to
    the CDN host; unit-tested with a fake opener only); running the one-shots from the
    Coolify-managed compose directory (assumption A3; deploy.md 11.3 says "verify");
    every VPS number.
  - for the security audit: review the four SECURITY DEFINER functions and `rag_release`
    (CREATEROLE with ADMIN on api_ro/ml_ro only, NOLOGIN, no members); ops can now create
    and drop release schemas, only through those functions (E8): create and finish need a
    release row in `importing`; drop accepts any release schema owned by rag_owner that is
    not on a runtime role's search_path, including the rollback target (corrected, I-4); a committed bundle is trusted content (CSV values are checked by
    constraints, foreign keys and recomputed hashes, not further); `bundle-fetch` follows
    HTTPS redirects to any host (integrity comes from the committed sha256); for up to
    60 s after an activation api and ml may read different releases (system-design 5.3);
    threat model rows DB-4, SQL-2, LIC-1 (bundle part) and CFG-5 (release log) can be
    ticked if the audit agrees; ADR-051 rejected options are listed for the review.
  - for Hamza:
    1. Which corpus production serves first. The prod file and its check say `full`, but
       `full` has no vectors or runs yet. (a) embed and evaluate `full` on the dev machine
       (est. 0.5 to 1.5 h embed, then `ml eval retrieval --config dense-bge-hnsw` and
       `fts` on full), export `--subset full --extra-subset dev2000`; or (b) ship dev2000
       now (measured, ready): change `SERVE_SUBSET` to `dev2000` in
       `docker-compose.prod.yml` and in check-compose-prod (devops). (a) matches the plan
       and ADR-044's "re-measure the gate on full"; (b) deploys sooner.
       **Decided by Hamza (2026-12-23): (b) first, `full` as a second release.** Done by
       devops the same day (prod file, check-compose-prod, deploy.md, ADR-050 amendment). The gate re-measurement on `full` moves to the second release.
    2. Approve the push (the earlier 7 unpushed commits plus these).
    3. When releasing data: GitHub Release with the `.tar`, commit `releases/rN.sha256`,
       publish, pin, deploy, then deploy.md 11.3.
    4. Your local volumes were initialized before this change: `bundle import` works
       there, `bundle activate` does not (no `rag_release`). Only matters if you want to
       try activation locally; `make down` recreates the volume (and deletes its data).

- **M5 devops: done (2026-12-13), local commits, not pushed** (`b07cd44`, `83b8edc`,
  `eda0ca6`, `07eeab8`, `0048cc3`; ADR-050; lessons.md "preparing the Coolify deploy with
  Docker off"). Docker Desktop was off the whole step:
  - built: `publish` job in `.github/workflows/ci.yml` (main only, after all 8 jobs; only
    job with `packages: write`; non-root check + Trivy; pushes
    `ghcr.io/hamzarezgui-dev/rag-eval-lab-<name>:sha-<commit>`, uploads `prod-images.json`);
    `docker-compose.prod.yml` (images only, `:unpublished` until pinned with
    `scripts/pin-prod-images.mjs`; no `ports:`; only web routable; limits from plan
    section 10; `SERVE_SUBSET` full; no `INTERNAL_*`; secrets `${VAR:?}`; new one-shot
    `models-init` downloads bge, replacing "bge baked into the image" of ADR-025, see
    ADR-050); `.github/scripts/check-compose-prod.mjs` (`--require-pinned`) in CI lint and
    `make lint`; `docs/deploy.md`; `scripts/smoke.mjs` (`make smoke SMOKE_URL=...`);
    `scripts/vps-check.sh` (read-only, Hamza runs it on the VPS); `.dockerignore` gaps fixed.
  - verified: prod compose renders (`docker.exe compose config`) and passes both checks;
    19 mutations each fail the prod check; `make test-scripts` 15/15 (rerun by the main
    session: pass); publish push step and `vps-check.sh` against a stub docker.
  - **unverified**: no image built, run or scanned locally; the publish job on GitHub
    (login, push, digests, wall time); smoke against a real stack; every Coolify behaviour
    listed in deploy.md (labels, `internal: true`, cpuset, oom_score_adj, memswap,
    `${VAR:?}`, profiles, watch paths); every VPS number.
  - for the security audit: migrate has no HEALTHCHECK (one-shot); db and migrate are not
    read-only rootfs (as in dev); build provenance attestations (SC-2, optional) not added.
  - for Hamza: approve the push (the first green main run then publishes to GHCR); make
    the 6 GHCR packages public once; swapfile + swappiness 10 and check `docker info` has
    no "No swap limit support"; auto-deploy via watch path on `docker-compose.prod.yml`
    or manual (recommended over deploy-on-every-push); deploy now (healthy but no corpus)
    or after the bundle step; check `.env.example` has `LLM_API_KEY` and `SERVE_SUBSET`.

0. **test-engineer S4: done (2026-12-13), local commits, not pushed** (`b8d6a7a` tests,
   `62bf83e` docs; `docs/test-strategy.md` "Lane G on `/internal/answer`", lessons.md
   2026-12-13). 7 deterministic e2e tests in `apps/api/test/ask.e2e-spec.ts` (describe at
   line 860): ordering both ways, FIFO among internal calls, shared capacity (503 `busy`),
   lane freed only after llm lets go on disconnect, and after an llm reset. Mutation
   check: bypassing the lane fails 6/7, a separate lane 7/7, skipping the drain 1/7 (the
   test aimed at it). api 470 unit + 170 e2e; full e2e 10/10 repeats; new block 10/10
   under process stalls. No production code changed.
   **Reviewer re-check of `6b5dd0b..HEAD` (2026-12-13): no blockers.** Earlier S1, S2,
   N1 to N4 and S4 confirmed fixed; ADR-048 security (free text cannot reach a stored
   answer, `__proto__` keys, budget race) and ADR-049 warm-up (Docker healthcheck uses
   `/health/live`) checked OK. One should-fix and three nits, all done by backend-dev
   (`093ddae` test, `80bd5e0` ADR-048 amendment 2026-12-13): once the global budget is
   used up the per-client cap does not apply to stored-only asks (kept on purpose, no
   generation cost; e2e locks the order, swapping it fails the test); ADR says prefix
   match, not "top-3"; note on future `in_prompt` prefixes in the ADR and
   `build-stored-answers.mjs`; admission tokenize ignoring client abort (bounded by 2 s)
   recorded as a known limitation. api 470 unit + 171 e2e, lint and typecheck clean.
   Not run: `make test-ml` (Docker off; no ml change since `ef9c788`, which CI ran green).
   **Pushed 2026-12-13 (`3c20721..b639b30`, approved by Hamza); ci run 49164376843 green,
   all 9 jobs (eval gate not triggered: no retrieval change). M4 is closed. Next: M5.**
1. **backend-dev after the M4 review: done (2026-12-12), pushed (in `3c20721`)**
   (`3d7d40e`..`ef9c788` plus the docs commit; lessons.md, the three entries after
   "orjson advisories"):
   - S1 (`3d7d40e`): a client that left during admission was never cancelled (it got
     retrieval, a generation, a cap unit, and kept its in-flight token). Reproduced first
     with an e2e test (fake llm holds `/tokenize`, client drops its own socket): 1
     completion on both routes before, 0 after. The close listener now goes on before
     admission.
   - S2 + N1 (`2892f6a`): whitespace-only or invisible-only answer -> `invalid_output`
     (`answer_empty`); a repeated top-level key -> `invalid_output` (`duplicate_key`), so
     the streamed answer is always the validated one. None of the 300 stored answers is
     affected.
   - N3 (`5efbb38`): the shared unknown-client bucket gets min(10, ask limit) = 4/min.
   - N4 (`775780f`): a passage empty after sanitizing is skipped, not the end of the fill.
   - N2 (`30d0e4b`): Ask not enabled -> 503 `ask_disabled` (no Retry-After); web maps it
     to the same fixed text and keeps the old mapping as a fallback; openapi.json
     regenerated.
   - DOS-13 (4) (`46fb48b` api, `f21b99a` web; ADR-048): with the global budget used
     up, a gen200 dataset question asked with dense, k 3 gets `done {outcome: "stored"}`
     with the stored run's answer, if live retrieval returns exactly its prompt passages
     (content keys, not chunk ids). Committed file `apps/api/src/ask/stored-answers.json`
     (200 answers) built by `apps/api/scripts/build-stored-answers.mjs`. Live on a
     throwaway copy of the m4 DB: 200 of 200 stored, 0 extra generations.
   - Cold start (`ef9c788`; ADR-049): ml-serve runs 8 fixed dense searches before
     `/health` 200. Cold first dense query 482 to 491 ms before, 5.8 to 6.2 ms after
     (3 runs each, OS page cache of the DB files dropped); readiness 1.0 s -> 1.8 to 2.1 s.
   - Results: api 470 unit + 163 e2e, web 477 Vitest, `make test-ml` 963 passed / 26
     skipped, `make lint` clean (incl. ruff and the compose llm check). Throwaway project
     `rag-eval-lab-bd` (own image tags, copied pgdata volume, m4 models mounted
     read-only) removed after; m4 volumes untouched.
2. **frontend-dev: done (2026-12-12), local commits, not pushed.** Ask tab `/ask`
   (`apps/web/components/ask/`, `apps/web/lib/{sse,ask}.ts`): POST + own SSE parser
   (split-at-every-byte test, XSS-3), streaming answer with cancel, citations linking to
   the passages (unknown ids shown as such), timing panel from the done event (nulls
   left out), "No confident answer" (low_relevance), "Not supported by the shown
   passages" for answers without valid citations (PI-6), fixed UI text per refusal and
   stream error code (XSS-4), the visible model/injection note, focus management and a
   polite status region. 60 Vitest tests in `components/ask/` + contract fixtures for
   the Ask*Event schemas; XSS fixtures as unit tests (the Playwright XSS fixtures with
   the fake llm remain for e2e-tester). Checked on the real llm in `rag-eval-lab-m4`
   (dev2000, web on 127.0.0.1:3100, stopped after; it now also has a `web` container
   and a rebuilt `rag-eval-lab-m4/web:dev` image); screenshots `e2e/screenshots/ask-*.png`.
   Stored gen200 answers when the budget is reached (DOS-13 (4)): built since
   (backend-dev, ADR-048, item 1 above).
3. **devops: done (2026-12-12), local commits, not pushed** (ADR-046, lessons.md):
   - `images` job builds the llm image (no GGUF), non-root check, smoke step (binary loads,
     entrypoint exits 64 without a key and with `LLAMA_ARG_*`, no gguf/curl/wget), Trivy
     with the same policy (fixable HIGH/CRITICAL fail). Local: 298 MB disk / 80.1 MB
     content, Trivy 0 HIGH/CRITICAL (fixable or not). Dependabot now covers `apps/llm`
     (Ubuntu base only; llama.cpp re-pins stay manual) and the fake-llm Dockerfile.
   - fake llm for e2e: `apps/api/test/fake-llm/` (the Jest `fake-llama.ts` as a
     container, answers picked by `fake-llm:<case>` markers, see `server.ts`),
     `docker-compose.fake-llm.yml` (CI sets `COMPOSE_FILE` and a dummy `FAKE_LLM_KEY`),
     Playwright project `ask` (`E2E_FAKE_LLM=1`, runs `e2e/tests/ask*.spec.ts`), smoke
     `e2e/tests/ask-smoke.spec.ts` (SSE event order, tokens = answer, citations in the
     prompt, llama timings; the Ask page shows answer, citations, gold). Local throwaway
     run (`rag-eval-lab-ci`, removed after): 34/34 Playwright incl. the 2 new tests;
     every marker and an off-topic gate stop checked through web (lessons.md).
   - ml-cli job reviewed: cache keyed by `pins.py` (renamed `models-bge-hhem-flan-`),
     677 MB, verify-only 2 s locally; no remote code (own urllib downloader, safetensors
     only, sha256 + strict unpinned-file check, `trust_remote_code=False`). Stale "same
     key as ml-cli" comments in ci.yml/eval-gate.yml fixed.
   - Added CI wall time: not measured on runners; expected small (e2e: fake-llm build
     shares the api's npm ci layer, ask project about 3 s locally with the 2 smoke tests,
     about 35 s with the e2e-tester journeys (22 tests, 0.3 to 2.9 s each); images job runs in
     parallel and adds one 314 MB pull, a ~30 s build and one Trivy scan).
   - **e2e-tester: done (2026-12-12), local commits, not pushed.** Ask journeys on the
     `ask` project (fake llm), 20 new tests in `e2e/tests/ask-{journeys,errors,xss,a11y}.spec.ts`
     and `e2e/tests/support/ask.ts`: dataset question (streamed in several steps,
     citations focus and highlight their passage, llama timings, gold), free text (no
     gold, nothing in the URL), relevance gate "No confident answer" (0 fake-llm calls,
     checked in its logs), "Not supported" behind a disclosure, abstain; fixed UI text
     for `invalid_output`, `truncated`, `generator_unavailable` (mid-stream, and mocked
     503 with and without Retry-After), `ask_in_progress` (second tab); Cancel from the
     keyboard and the next ask; XSS fixtures (`fake-llm:xss` on the real path, plus a
     mocked stream with hostile passages, titles, gold, forged SSE frames, unknown
     citation ids); axe in 6 Ask states, keyboard-only journey, 390 px. 429 and
     daily_limit stay in the api Jest e2e. `docker-compose.fake-llm.yml`:
     `ASK_LIMIT_PER_MIN` 120 and `ASK_DAILY_PER_CLIENT` 1000 (measured: 20 generations
     and 36 asks per run, all inside one minute).
     Throwaway `rag-eval-lab-e2e` (own image tags, removed after): `ask` project 22/22
     in each of 4 runs (36.0 s, 34.1 s, 34.0 s, and 35.5 s from the rebuilt image with
     the tests baked in as in CI), no flake; every ask spec file and the
     stateful tests also pass alone; full suite (default + real-runs + ask) 54/54.
     Mutation check: a web build that renders the answer with `dangerouslySetInnerHTML`
     fails both XSS tests.
   - **test-engineer: done (2026-12-12), local commits, not pushed** (lessons.md, the two
     entries of 2026-12-12 at the end; `docs/test-strategy.md` "M4 test pass"):
     - api e2e flake: root cause found and fixed in test code (`0b0bed0`): a 400 ms llm
       idle timeout in `testConfig` for every test, with api and fake in one event loop.
       Reproduced only by freezing the Jest processes for 0.3 to 0.9 s (8 of 8 runs
       failed, 11 different tests); after the fix 21 of 21 runs passed under the same
       stalls (16 parallel, 5 `--runInBand`). Plain repeats (10) and 16-thread CPU load
       (8) never failed, before or after. Jest source maps fixed (`9df4a68`).
     - `e2e/`: prettier and tsc with web's pinned versions and config, in `make lint` and
       the CI lint job (`2bd7f8b`); 15 files formatted (`b32404d`).
     - M4 gaps filled: output validation boundaries (`294fe4d`, 4 api unit tests);
       Playwright "not compressed, not buffered" through the real web (`5e95ccc`).
     - Results: api 445 unit + 151 e2e, api integration 75 (throwaway db), web 468,
       Playwright default + ask 46/46 in each of 3 runs (throwaway `rag-eval-lab-te`,
       own image tags, removed after); node lints, tsc and actionlint clean. `make
       test-ml` and the Docker parts of `make lint` (ruff in ml-test, the compose llm
       check) were not run: the permission check refused my run of `make test-ml`.
       No ml or compose file changed since `af013c5`.
   Next: **reviewer**. Ask Hamza before pushing.
   **devops: CI `security` job fixed (2026-12-12), local commits, not pushed** (ADR-047,
   lessons.md "orjson advisories"). Runs 49006258201 and 49007137098 failed on 4 orjson
   3.13.0 advisories (PYSEC-2026-4403 to 4406, no fixed release on OSV or PyPI) in
   `requirements-cli.lock` only. Cause: ranx requires and imports orjson (`# via ranx`);
   the `# via fastapi` above it belongs to opentelemetry-api. `make lock` gave no diff.
   Fix: time-boxed `--ignore-vuln` for those 4 IDs on the ml-cli pip-audit line only,
   plus `.github/scripts/pip-audit-waivers.py`, which fails the job once a fix is out, an
   ID is no longer reported, or after **2027-01-12**. Verified locally: the CI step
   extracted from ci.yml passes (2 strict audits clean, ml-cli "4 ignored", licenses ok),
   waiving 3 of 4 IDs still fails, `make test-ml` 959 passed / 26 skipped, ml-cli eval
   gate PASS 36/36 (throwaway `rag-eval-lab-orjson`, own image tags, removed after).
   Hamza: Dependabot alerts look disabled on the GitHub repo (the API returns 404), so
   CI is the only warning. Turning them on is your call.
4. After M4: M5 deploy (Hamza adds the 2 GB swapfile first, deploys himself on Coolify;
   re-measure the relevance gate on the served `full` corpus, ADR-044), M6 multi-hop fix,
   then harden (security audit, sre) and the writer step.
5. After M6: **M7 live Wikipedia fallback** (approved by Hamza as a milestone; designed
   2026-12-12, not started): `docs/plan.md` section 13 M7 (sub-steps M7.0 to M7.6),
   ADR-045 (Proposed), `docs/system-design.md` section 15. First step is the security
   agent's threat model update (M7.0) and Hamza's answers to plan.md section 17 "M7
   questions".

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
  - upcoming: approval to push the S4 commits (M4 up to `3c20721` is already pushed); deploy timing for M5;
  - the Dependabot images PR (ml, db, e2e) has a failing ci run (49025286607).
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
- api e2e flake: **fixed** (`0b0bed0`, lessons.md 2026-12-12 "the api e2e flake"). The
  original 3 failures were never seen again, so the match is by mechanism: the same
  kind of failure was reproduced with process stalls and is gone under them. If a red
  api e2e run shows up again, keep its log (failure locations are now correct,
  `9df4a68`).
- Not run by test-engineer (permission check refused `make test-ml`): `make test-ml`
  and the Docker parts of `make lint` (ruff in ml-test, the compose llm check). No ml or
  compose file changed in that step; run them before pushing. Update 2026-12-12
  (devops): `make test-ml` ran on a throwaway project at `ac2bc17` plus the CI fix:
  959 passed, 26 skipped. Update 2026-12-12 (backend-dev, after the review fixes):
  `make test-ml` 963 passed, 26 skipped; full `make lint` (ruff in ml-test, the compose
  llm check included) exit 0.
- orjson and Pillow waivers (ADR-047) and the dbmate waiver (ADR-052) expire 2027-01-12: CI
  goes red then, or sooner if a fix ships.
- Stored answers (ADR-048) were made on dev2000. On `full` (M5) some gen200 questions may
  retrieve another top-3 and then fall back to `daily_budget_reached`: measure how many
  on the VPS. The unit test fails when `PROMPT_VERSION` changes (re-run gen200, rebuild
  the file).
- The ml warm-up (ADR-049) covers startup only; cold retrievals after page-cache eviction
  while ml runs are not covered (sre: watch retrieval p99 on the VPS).
- `make test-ml` (2026-12-12, backend-dev) re-tagged `rag-eval-lab/db:dev` and
  `rag-eval-lab/migrate:dev` (new image ids, built from the same `db/` tree). Hamza's
  running containers were not touched. His next `up` without `--build` uses them.
- Threat model: DOS-13 (4) and the review fixes are not yet ticked in
  `docs/threat-model.md` (security agent's file).
- Hamza committed `.env.example` (`1fa4e89`, "added env example missing variables");
  agents have not read it, so the `.env.example` item below may be out of date.
- Throwaway compose project `rag-eval-lab-m4` (images `rag-eval-lab-m4/*:dev`, volumes
  `rag-eval-lab-m4_{gguf,models,pgdata}`) is stopped but its volumes are kept: `gguf`
  holds the verified 2.1 GB GGUF; `models` holds bge, granite, gen-tokenizer, dataset,
  HHEM and flan-t5-base; `pgdata` now holds the **dev2000** corpus with bge vectors and
  HNSW (the ci corpus was deleted there, since HNSW needs one corpus per embedder) and
  the two stored gen200 runs. Its api image `rag-eval-lab-m4/api:dev` still has the
  first gate (dense 0.61, fts 0.59): rebuild it before any live check of the amended
  0.60 / 0.58 (the relevance re-run needed only db, migrate, ml and a rebuilt ml-cli). It was run with an
  override file (image names, `SERVE_SUBSET=dev2000`, internal route) that lived in the
  agent's scratch dir; `docker-compose.eval.yml` is the committed equivalent of the
  internal-route part. `docker volume rm` them when no longer needed.
- Writing ml-cli reports into `eval/reports` from Hamza's default project failed with
  PermissionError (CLI_UID/CLI_GID did not reach docker.exe); use `--report-dir /tmp/eval-reports` or WSLENV.
- Docker Desktop stops when the PC restarts or sleeps: ask Hamza to start it (agents must not).
- HotpotQA titles with HTML entities (e.g. `&quot;`) render literally (ingest decision, open).
- The HNSW rebuild tolerance and gate are calibrated; reranking dense's own top 20 and N=50 are not measured (ADR-039 next experiments).
- Hamza's local stack (`rag-eval-lab` project, volume `rag-eval-lab_pgdata`) holds ci + dev2000
  corpora with bge vectors and 3 dev2000 eval runs; do not touch it.
- Databases initialized before 2026-12-22 (Hamza's dev volumes, the m4 volume) have no
  `rag_release` role: `ml bundle activate` fails there with a clear message; import,
  export and everything else work. Production gets a fresh volume, so it has it.
- `make test-ml` and `make lint` (2026-12-22) re-tagged `rag-eval-lab/{db,migrate,ml-test}:dev`
  again (new init script and migration inside); Hamza's running containers were not touched.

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
- **gen200** (2026-12-12, dev machine, llm with VPS limits, dense retrieval on dev2000,
  through `/internal/answer`; `eval/reports/dev2000/gen200/summary.md`):

  | run | n | EM | F1 | HHEM | cit. precision | cit. recall | gold in prompt | compliance | TTFT p50 |
  |---|---|---|---|---|---|---|---|---|---|
  | k_gen 3 | 200 | 0.415 | 0.532 | 0.679 | 0.861 | 0.547 | 0.775 | 1.0 | 4.7 s |
  | k_gen 5 (fixed 100 of gen200) | 100 | 0.430 | 0.547 | 0.678 | 0.844 | 0.575 | 0.815 | 1.0 | 8.4 s |

  - same 100 questions: k_gen 5 vs 3, EM 0.430 vs 0.450 (4 better / 6 worse, p 0.75),
    F1 0.547 vs 0.538 (10 / 8, p 0.81), gold in prompt 0.815 vs 0.765 (10 / 0, p 0.002):
    k_gen 3 stays the default (ADR-026);
  - HHEM mean 0.698 on exact-match answers vs 0.664 on wrong ones: weak signal on short spans;
  - EM/F1 equal to the official `hotpot_evaluate_v1.py` functions on the stored answers.
- **HHEM parity** (ADR-043): own loader vs upstream remote code (run once, isolated), 20
  pairs, max |diff| 1.2e-7 (batch 1) / 3.6e-7 (batch 8); card examples within 1e-4.
- **Relevance gate** (ADR-044 amended 2026-12-12, free text, k 3, dev2000; rule: gen200
  min rounded down to 2 significant digits, strictly below, minus one step of slack):
  dense 0.60 (gen200 min 0.611671, margin 0.0117, stops 29/40 off-topic, gates 4/1,800
  other dev2000 questions; at 0.61 it was 32/40 and 8/1,800), fts 0.58 (min 0.6, stops
  10/40, 2 more retrieve nothing, gates 5/1,800; same as at 0.59), hybrid off (0.015 would
  stop 0/40). Re-run: same top-1 distributions and off-topic scores as the first run.
- **ml cold start** (2026-12-12, dev machine, throwaway copy of the dev2000 DB, OS page
  cache of the DB files dropped, 3 runs each; ADR-049): first dense query 482 to 491 ms in
  the HNSW search before the warm-up, 5.8 to 6.2 ms after; warm-up 906 to 967 ms;
  `/health` 200 after 0.98 to 1.02 s before, 1.84 to 2.14 s after.
- **Release bundle, dev2000** (2026-12-22, dev machine, throwaway projects; ADR-051,
  lessons.md): 47.9 MB (vectors 36 MB), export 9.4 s; import + verify + activate 23.5 s
  (load 4.0 s, foreign keys + HNSW + ANALYZE 5.4 s, verify 13.6 s); ops peak 77 MB;
  ANN parity (HNSW rebuilt at import vs the stored dev run, 2,000 questions, ef 200)
  mean overlap@10 0.99505 and 0.9951 in two imports; FTS replay 50/50 identical.
- **Not measured yet**: anything on the VPS (incl. the ADR-028 `free -m` and VPS-TTFT
  parts, and the gate on the `full` corpus); a `full` bundle.
