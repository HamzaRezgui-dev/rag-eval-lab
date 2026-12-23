# rag-eval-lab: pre-deploy security audit (M5)

- Date: 2026-12-23
- Commit: `2028aa1` (14 commits ahead of `origin/main`; nothing deployed)
- Target: Coolify on the OVH VPS (4 vCPU, 7.7 GB RAM), `rag-eval-lab.hamzabuilds.dev`,
  anonymous public demo, no accounts, no user data stored
- Scope: application code, release bundles (ADR-022, ADR-051), prod compose and
  Dockerfiles, CI workflows, dependencies, git history, repository settings (read-only)

**Verdict: do not deploy yet.** H-1 must be fixed first. L-1 also stops the release
mechanically: the `publish` job cannot go green as things stand. M-1 and M-2 should be
handled before the first deploy (M-1 needs decisions made before the database volume is
created).

**Update, 2026-12-23, after the fixes** (written by the main session, not re-audited; the
findings below are kept as the audit wrote them):

| ID | Now | Commits |
|---|---|---|
| H-1 | Fixed: Next.js 16.5.2 and a 405 on HEAD. The same 8,000 HEAD burst no longer crashes `web` (102 MB after, 138 MB peak) | `a5d35f5`, `f49f273` |
| M-1 | Fixed in the repository: superuser password removed at first boot, placeholders for unused secrets enforced in CI. To confirm on the VPS | `675b011`, `9be3ff0` |
| M-2 | Accepted risk (ADR-053); `vps-check.sh` measures egress and warns | `ebceb0f` |
| L-1 | Pebble removed; dbmate and Pillow waived until 2027-01-12 (ADR-052, ADR-047). Not run on GitHub yet | `119f11a` |
| L-2 | Advisory check added to `docs/deploy.md`; Dependabot alerts are still off (Hamza) | `c52f7ab` |
| L-3, L-4 | Open (Hamza; L-4 needs the log retention from the VPS) | - |
| I-1 | Fixed: CSP on every page request | `31f3841` |
| I-3 | `migrate` is read-only; `db` accepted | `9be3ff0` |
| I-4 | Comment and STATUS.md corrected | `8b3c875`, `c52f7ab` |

"Proven" = run during this audit. "Read" = concluded from code or upstream source only.

## 1. Findings

| ID | Severity | Where | Finding | Status |
|---|---|---|---|---|
| H-1 | High | `apps/web/package.json:19`, `apps/web/app/api/[...path]/route.ts:136` | One client can crash `web` with HEAD requests (Next.js 16.5.0, CVE-2026-154801) | Open, proven |
| M-1 | Medium | `docker-compose.prod.yml:31` and every `environment:` block; `db/init/10-roles.sh` | Coolify copies all six secrets into every container; the Postgres superuser accepts network logins | Open; Coolify part read, needs confirmation on the VPS |
| M-2 | Medium | `docker-compose.prod.yml:442-448`, `scripts/vps-check.sh:122-124` | Coolify adds a non-internal network to every service, so `backend: internal` does not block egress | Open; Coolify part read, needs confirmation on the VPS |
| L-1 | Low (blocks the release) | `db/Dockerfile.migrate:2`, `apps/llm/Dockerfile:20`, `.github/workflows/ci.yml:399-403` | New advisories turn the `images` and `security` jobs red, so `publish` never runs | Open, proven |
| L-2 | Low | `.github/workflows/ci.yml:380-384`, repository settings | CI did not see the Next.js advisories; Dependabot alerts are off | Open, proven |
| L-3 | Low | GitHub repository settings | `main` has no protection, and a push to it publishes images | Open, proven |
| L-4 | Low | `README.md` "Privacy" | The proxy's access log (IP, URL, retention) is not mentioned | Open, read |
| I-1 | Info | `apps/web/proxy.ts:33` | Pages requested with a prefetch header get no CSP | Open, proven |
| I-2 | Info | `db/init/10-roles.sh` | `api_ro` and `ml_ro` can change their own role settings, e.g. remove the 2 s timeout | Accept, proven |
| I-3 | Info | `docker-compose.prod.yml` (db, migrate) | Root filesystem not read-only | Accept, read |
| I-4 | Info | `db/migrations/20261222120000_release_schemas.sql:10-13` | Comment (and STATUS.md) say every release function needs an `importing` row; `release_drop_schema` does not | Open, proven |
| I-5 | Info | `.github/workflows/ci.yml` (publish) | No build provenance attestation (optional part of SC-2) | Accept, read |

Counts: Critical 0, High 1, Medium 2, Low 4, Info 5.

### H-1 (High): one client can crash `web` with HEAD requests

**Scenario.** Next.js answers HEAD on a route that exports only `GET` by running the GET
handler and dropping the body. Our proxy route returns a streamed body, which then stays
in memory until its 10 s timer ends. A script sends a few thousand
`HEAD /api/runs` in under 10 s. The api's rate limit does not help: the 429 responses are
retained too. `web` hits its 128 MB heap cap and dies, taking the only public service
down. Docker restarts it and the script repeats.

**Evidence (proven)**, on the `rag-eval-lab-m4/web:dev` image (Next.js 16.5.0) with the
production limits (256 MB, 128 MB heap, read-only) and a fake api, 40 connections from one
client:

| Test | Result |
|---|---|
| 16,000 GET, small 429 bodies | stable at about 112 MB |
| 8,000 HEAD, same bodies | process dead about 11 s after container start, exit 139, "JavaScript heap out of memory" |
| 6,000 GET, 120 KB bodies (a real `/api/runs/:id/results?pageSize=50` is 118 KB) | stable at about 106 MB |
| 4,000 HEAD, 120 KB bodies | 255 MB after 2,000, then crashed |
| 600 HEAD every ~17 s, 120 KB bodies | levels off at 165 MB, so it takes a burst |
| 6,000 HEAD, 120 KB bodies, web rebuilt with `next@16.5.2` | stable at about 102 MB |

Upstream: GHSA-88fg-wmqf-r2vf, fixed in 16.5.2 (2026-12-15). The other seven advisories in
that release do not apply here: no Server Actions, default `distDir`, `/_next/image`
returns 404 (tested), no `<Link>` built from untrusted text, the proxy file is not an
access control, no Turbopack font fetching found.

**Fix (frontend-dev).** Set `next` and `eslint-config-next` to 16.5.2 (Dependabot PR 18
contains it). Also export a `HEAD` handler from the proxy route that returns 405 without
calling the api, with a unit test, so the route does not depend on the framework fix. PR 18
fails one web test (`AskApp.test.tsx`, "stream error daily_budget_reached", an
element-identity assertion) that must be looked at.

### M-1 (Medium): every container receives every secret on Coolify

**Scenario.** The compose file gives each service only its own credentials (DB-5). Coolify
v4 rewrites it: it adds `env_file: .env` to every service, and `.env` holds all variables
of the resource. A code-execution bug in `web`, `ml` or `llm` then yields
`POSTGRES_PASSWORD`, and the database accepts the superuser over the network. That gives
full control of the data and a shell in the `db` container (`COPY ... PROGRAM`). It also
voids two design splits: `bundle-fetch` (egress, no credentials) and `ops` (credentials,
no egress), and "no service connects as superuser". It needs another bug first, hence
Medium.

**Evidence.**
- Read: `bootstrap/helpers/parsers.php` line 2593 and `ApplicationDeploymentJob.php`
  `withRepositoryEnvFiles`, Coolify branch `v4.x` on 2026-12-23. The version on the VPS is
  unknown: needs confirmation.
- Proven: rendering our file with that change gives all ten services all six secrets. A
  non-empty literal in `environment:` wins over `env_file`.
- Proven: a throwaway db from our image accepts `postgres` over the Docker network with
  its password.

**Fix (devops, with data-engineer for the init script), before the first deploy because
the init script runs once on an empty volume:**
1. At the end of `db/init/10-roles.sh`, run `ALTER ROLE postgres PASSWORD NULL`. Network
   logins as superuser then fail; `docker exec` over the local socket still works for
   break-glass. Check that no test logs in as `postgres` over TCP. Not tested here.
2. In every service, set each secret it does not use to a literal such as
   `not-for-this-service`. It must not be empty: Coolify replaces an empty value with the
   stored one. Make `check-compose-prod.mjs` require this (its "bundle-fetch has no
   environment" rule changes accordingly).
3. In `vps-check.sh`, fail if a container's value for a secret it should not have differs
   from the placeholder, without printing values, and fail on any `INTERNAL_*` variable.

### M-2 (Medium): `internal: true` does not isolate the backend on Coolify

**Scenario.** Coolify adds a network named after the resource to every service and connects
its proxy to it. That network is a normal bridge. A compromised `llm` (native parser code)
or `ml` could then send data out or fetch tools, which EXP-5, EXP-9 (4) and SC-11 rule out.
Other apps are not on that network, so they do not gain access to `db` or `llm`.

**Evidence.**
- Read: `parsers.php` lines 1461 and 2056-2058; `ApplicationDeploymentJob.php` lines
  1037-1040 (`docker network create --attachable`, no `--internal`).
- Proven: a container on an internal network only has no egress; attached to a second,
  ordinary network, it reached github.com.
- Read: `vps-check.sh` line 124 prints `ok` even when it shows `internal false`. Line 122
  will fail on `coolify-proxy`, with no guidance on what to do.

**Fix.**
- devops: make `vps-check.sh` test egress directly from `db`, `ml`, `api` and `llm`,
  report a non-internal network as a failure, and treat `coolify-proxy` as a named,
  separate case. Correct EXP-5 and `docs/deploy.md`.
- Hamza (decision D-1): either accept the egress, or block it on the host with a
  `DOCKER-USER` firewall rule for that network's subnet, leaving `models-init`,
  `llm-init` and `bundle-fetch` able to download. Coolify's "raw compose" mode avoids the
  rewriting, but then the Traefik labels must be written by hand.

What still holds without network isolation: the llm API key, scram passwords, no published
ports, and Traefik routing only to `web`.

### L-1 (Low, blocks the release): the publish job cannot succeed

**Evidence (proven).**
- `images` fails on all four open Dependabot PRs (runs of 2026-12-19), on fixable HIGH Go
  advisories (CVE-2026-97044, 97047 to 97050, 97053) in two binaries: `dbmate` in the
  migrate image and `/usr/bin/pebble`, which ships in the Ubuntu 26.04 base of the llm
  image. `main` uses the same files. The dbmate 2.39.0 bump of PR 14 still has them.
- `security` passed on 2026-12-19 but will fail now. pip-audit reports CVE-2026-137940 in
  Pillow 13.0.0 (published 2026-12-22, no fixed release), in `requirements-cli.lock` only,
  and the waiver list covers only orjson.

**Exposure: practically none.** dbmate talks only to our own database, pebble is never
started, and ml-cli is never deployed and does not use Pillow's `ImageMath`.

**Fix (devops).**
- llm: `rm -f /usr/bin/pebble` in the runtime stage, as the db image does for gosu.
- migrate: either build dbmate 2.39.0 from source with Go 1.27.5 and `golang.org/x/net`
  0.64.0, or add a dated waiver limited to that binary and these IDs.
- Pillow: add CVE-2026-137940 to the dated waiver list and to ADR-047.

### L-2 (Low): CI is blind to the advisories that matter most

`npm audit` reports 0 production vulnerabilities for `apps/web` today (proven), although
the vendor published H-1 on 2026-12-15: the advisories are not in GitHub's global
database yet (404 on 2026-12-23). Dependabot alerts and security updates are disabled on
the repository (proven), while `.github/dependabot.yml` says they are the safety net.

**Fix.** Hamza: enable Dependabot alerts and security updates (free on public repos).
devops: read the Next.js release notes before each deploy; add it to the
`docs/deploy.md` checklist.

### L-3 (Low): `main` is unprotected

No branch protection and no ruleset (proven). A stolen token or a mistaken force-push can
rewrite history or publish images. The digest pin limits the effect: nothing reaches the
VPS without a pin commit, but that commit is itself a push to `main`.

**Fix (Hamza).** Add a ruleset on `main` that blocks force-pushes and deletion. Optionally
require actions pinned by SHA in the Actions settings; every action already is.

### L-4 (Low): the privacy note leaves out the proxy log

The README says the app stores no IP address, which is true of the app. Traefik's access
log does record IP and URL (fact F4), and PRIV-3 asked for that, with its retention.

**Fix (writer), after Hamza checks the log's rotation on the VPS.**

### Info

- **I-1**: `curl -H 'purpose: prefetch' /` returns no CSP. No XSS was found, so nothing is
  exploitable today. Fix (frontend-dev): remove the `missing` block in `proxy.ts`.
- **I-2**: `ALTER ROLE api_ro SET statement_timeout = 0` works as `api_ro`. PostgreSQL lets
  every role do this. It needs SQL injection first, and none was found.
- **I-3**: `db` must write its data volume, and both keep non-root, no capabilities and
  no-new-privileges. Setting `read_only: true` on `migrate` is worth trying (devops).
- **I-4**: `ops` can drop any release that is not on a runtime role's search_path,
  including the rollback target. The pruning needs this. Fix the comment (data-engineer).
- **I-5**: digests are pinned from the run's artifact, which is enough for this project.

## 2. Release bundles (new code): no blocking finding

| Question | Result |
|---|---|
| Definer functions | All six pin `search_path`; the four release ones to `pg_catalog, pg_temp`, with other objects schema-qualified. EXECUTE only for `ops`. Names pass a regex and `%I`. Injection, newline, `public` and `rag` attempts were refused (proven) |
| `rag_release` | NOLOGIN, no members, ADMIN without INHERIT or SET on `api_ro` and `ml_ro` only (proven from the catalog) |
| `ops` | Cannot SET ROLE, alter `api_ro`, create schemas, tables, temp tables or functions, delete from a release, rename a release row or delete events (proven). It can set a release's `status` freely, which only affects its own workflow |
| `api_ro`, `ml_ro` | Cannot call the release functions, read `public.release` or create objects (proven) |
| Trust anchor | The sha256 must be in the image's `releases/` before the file is opened, and must match before the tar is parsed (`archive.py` `open_bundle`) |
| Tar and gzip | Nothing is extracted to disk; allowlisted names; links, traversal, duplicates and trailing data refused; size and decompression caps. 64 unit tests rerun, all pass; the image's source equals HEAD |
| Time of check, time of use | Hash and tar use one open descriptor; member hashes are checked again during COPY, before commit; `ops` mounts the volume read-only |
| Redirects in `fetch` | HTTPS only, any host. Acceptable: the operator types the URL and the sha256 decides |
| SQL identifiers | Built only in `sqlid.py` from fixed lists, quoted with `psycopg.sql.Identifier` |

**Is the 60 s window a security matter? No.** Passage text and gold flags come from `ml`'s
response; `api` does not join `ml`'s chunk ids to its own rows, and stored answers match by
content hash. Both releases are committed, verified data. The worst case is a wrong gold
marker or an error for up to a minute.

## 3. Threat model verification

| ID | Verdict | Evidence |
|---|---|---|
| DOS-13 (4) | Implemented | `ask.admission.ts:91`, `answer.service.ts:219` and `:278`; stored-only asks never generate |
| DB-4 | Implemented | `bundle/archive.py`, `fetch.py`, `release.py`; section 2 |
| SQL-2 | Implemented | `bundle/sqlid.py`; `retrieval/dense.py:67` uses `set_config` with a bind parameter |
| LIC-1 (bundle) | Implemented | `bundle/export.py:106-134` writes LICENSE and NOTICE; import refuses a NOTICE without CC BY-SA 4.0 |
| CFG-5 | Partial | Hashed client with a daily salt (`logging.ts:12`), release log, request id web to api to ml. Not passed to llm, which is acceptable: one request at a time |
| EXP-11 | Implemented, with ADR-041's deviation confirmed as acceptable | The route answers 404 unless enabled (`internal.controller.ts:47`), needs a 32+ character token, is not in web's allowlist, and `check-compose-prod.mjs` forbids `INTERNAL_*`. Skipping the daily caps matters only where the route is on |
| EXP-7 | Implemented | As above; traversal variants through web never reached the api (proven) |
| SC-1 | Implemented | All actions pinned by SHA, `contents: read` by default, `packages: write` only on `publish` (`ci.yml:501`), which runs only on pushes to `main`; no `pull_request_target`. See L-3 |
| SC-2 | Implemented, not exercised | `pin-prod-images.mjs` and `--require-pinned` accept only tag plus digest from one commit; the file still says `:unpublished`. Attestation not added (I-5) |
| DOS-1 | Implemented in code | Proven through web: forged `X-Forwarded-For`, `X-Client-IP` and `X-Real-Ip` are ignored and the rightmost entry is used. Next.js does not append to an existing header (answers V2). Real Traefik: VPS |
| EXP-1, EXP-4 | Implemented in the file | No `ports:`, `traefik.enable=false` on all but web. Verify on the VPS |
| EXP-5 | Partial | M-2 |
| DB-5 | Partial | M-1 |
| DB-2 | Implemented | `release_set_search_path`; section 2 |
| CFG-2 | Partial | 64 hex characters documented in `deploy.md` step 2; M-1 |
| CFG-3 | Implemented in code | All headers present (proven); TLS and redirect: VPS |
| CFG-4 | Implemented | Non-root, no capabilities, no-new-privileges; I-3 |
| CFG-6, EXP-9 | Implemented | Key through the environment; the entrypoint refuses a short key or `LLAMA_ARG_*` |
| CFG-7 | Implemented in code | 5 s and 125 s timeouts; current Coolify excludes `text/event-stream` from gzip (read) |
| DOS-6 | Partial | 16 KB body cap proven, including chunked bodies. Optional Traefik rate and in-flight limits not configured |
| DOS-8, DOS-16 | Implemented in the file | Log rotation, `oom_score_adj` 0 and -500; verify on the VPS |
| PRIV-3 | Missing | L-4 |

## 4. Checked and found fine

- **Input and errors**: strict DTOs (unknown fields rejected), fixed error bodies, no
  upstream text forwarded; web drops unlisted response headers (proven).
- **Cross-site POST**: wrong content type 415; foreign origin, `null` origin and
  cross-site fetch 403 (proven).
- **XSS**: no raw HTML rendering, `react/no-danger` is an error, links use fixed prefixes,
  SSE has one JSON-only writer.
- **Admission**: 4 asks per minute, one in flight per client, 20 and 500 per day, bounded
  key maps; missing client IP shares one strict bucket.
- **CI**: no untrusted text reaches a `run:` block; fork PRs get a read-only token and no
  secrets; `publish` logs in to the registry only in its last step.
- **llama.cpp b13119**: newer than every fixed version in the upstream advisories re-read
  today. The RPC advisory lists no fix, and RPC is not used.
- **Secrets**: gitleaks 8.30.1 over 265 commits, no leaks; targeted searches for common
  token formats, private keys and credentials in URLs found nothing; only `.env.example`
  was ever committed.
- **Dependencies**: `npm audit` finds 0 in production for api, web and e2e; 18 moderate in
  the api's Jest tooling (`glob`, `minimatch`), dev only. `pip-audit` finds 0 in
  `requirements.lock` and `requirements-dev.lock`.

### orjson waiver (ADR-047)

Still justified, and **no fixed release exists**. 3.13.0 is still the latest on PyPI; OSV
shows an upstream fix commit for one of the four (PYSEC-2026-4406) but no release. The
waiver script passes today. orjson is only in the ml-cli lock, which is never deployed.
Keep the 2027-01-12 review date.

### Open Dependabot PRs (four, not three)

| PR | Security fix? | Why it fails |
|---|---|---|
| 18 web-minor | **Yes: Next.js 16.5.2 (H-1)** | L-1, and one web test |
| 17 api-minor | None named in the PR text | L-1, and two lint errors (unnecessary type assertion) |
| 16 e2e-minor | None named | L-1, and 48 Playwright tests; probably because PR 16 moves the npm package and PR 14 the browser image, so take them together |
| 14 images | None effective (dbmate 2.39.0 still has the Go advisories) | L-1, and the same 48 tests |

## 5. Not checked

- `.env` and `.env.example` (not allowed); the running `rag-eval-lab` and `distill`
  containers, apart from a few read-only GETs to the local web.
- The full test suites, a rebuild of the images at HEAD, and a local Trivy scan (the CI
  logs of 2026-12-19 were used instead).
- A complete bundle import and activation: the SQL layer and refusals were run, the data
  round trip relies on the project's own tests.
- The real model: prompt injection, `/slots` and `/props` on the pinned build.
- Coolify's behaviour comes from its public source, not from the installed version.
- License scans were not rerun; their configuration was read.

## 6. Only verifiable on the VPS

1. Which variables each container really has (names only), and egress from `db`, `ml`,
   `api` and `llm` (M-1, M-2). Record the Coolify version.
2. A forged `X-Forwarded-For` through the real Traefik does not evade the limit. Coolify's
   default Traefik command sets no `forwardedHeaders` option (read), so it should not.
3. Traefik version, read timeout, access-log location, rotation and retention.
4. Labels, limits, users, read-only rootfs and `oom_score_adj` after Coolify's rewrite
   (`vps-check.sh`); generated hostnames return 404; no new open port.
5. TLS, redirect, HSTS, and SSE arriving event by event.
6. The marker-string privacy test on the deployed logs.
7. After H-1 is fixed: a short HEAD burst leaves `web` running.

## 7. Decisions for Hamza

- **D-1**: accept backend egress on Coolify, or block it with a host firewall rule (M-2).
  Suggested: accept for the first deploy once M-1 is fixed, and record it.
- **D-2**: dbmate, build from source or a dated waiver (L-1). Suggested: the waiver, since
  the affected HTTP code is never used by a one-shot that only talks to Postgres.
- **D-3**: enable Dependabot alerts and protect `main` (L-2, L-3).
