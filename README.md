# rag-eval-lab

Retrieval-augmented question answering over HotpotQA, with an evaluation lab that
measures how well each retrieval configuration finds the evidence a multi-hop question
needs. Everything is open source and runs on a CPU-only box with local open-weight
models (later milestones). Design: [`docs/plan.md`](docs/plan.md),
[`docs/system-design.md`](docs/system-design.md),
[`docs/threat-model.md`](docs/threat-model.md).

**Status: milestone 1 of 6 (walking skeleton, lexical search end to end).** Dense and
hybrid retrieval, the metrics core, the eval dashboard and generation arrive in M2 to M4.

![Search for a HotpotQA question with the gold paragraph highlighted](docs/img/m1-search.png)

## What M1 does

- Loads a committed, deterministic 100-question subset of the HotpotQA distractor
  validation split (80 bridge, 20 comparison; 992 deduplicated paragraphs).
- Searches it with Postgres full-text search, labeled honestly as "lexical, BM25-like but
  not BM25" (ADR-008). The query ORs the question's lexemes (see
  [lessons](docs/lessons.md): with AND semantics 95 of 100 questions return nothing).
- Shows the ranked paragraphs. For a dataset question, gold supporting paragraphs and
  gold sentences are highlighted, and gold paragraphs missing from the top k are named.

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
<http://localhost:3000/?qid=5adde3a45542997545bbbdc2>.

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

## Tests

| Layer | What | Command |
|---|---|---|
| Python unit | dedup, gold mapping, subset determinism, normalization, lane, API, static SQL guard | `make test-ml` |
| Python integration | ingest + FTS against real Postgres, hostile FTS inputs, role negative tests | `make test-ml` |
| NestJS unit | DTO validation, client-IP keying, ml client | `make test-api` |
| NestJS e2e | supertest, ml and db faked: validation, 413/422/429/503, forged headers | `make test-api` |
| NestJS integration | real app and repository SQL against Postgres as `api_ro` | `make up ingest test-api-int` |
| Web unit | proxy allowlist, traversal, forged X-Forwarded-For, CSRF checks | `make test-web` |
| Playwright | headers, gold highlighting, random question, XSS fixture rendered as text | `make up ingest e2e` |

CI (`.github/workflows/ci.yml`) runs the same commands, plus gitleaks, npm audit,
pip-audit, pip-licenses, Trivy (filesystem, licenses and images), actions pinned by SHA.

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
