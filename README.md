# RAG Evaluation Lab

**Live demo: <https://rag-eval-lab.hamzabuilds.dev>**

Some questions need facts from two different documents. This project measures which search method
finds both, on 7,405 questions, and answers questions with a small language model that cites its
sources. It is 100% open source, uses no paid API, and runs on one 4-core server without a GPU.

![Home page: a question and the two passages it needs](docs/img/home.png)

## What it found

Share of questions with **both** needed passages in the top 10 results:

| Search method | 2,000 questions, 19,327 passages | 7,405 questions, 66,581 passages | Median time, larger set |
|---|---|---|---|
| By meaning, exact | 73.8% | **67.6%** | 99 ms |
| By meaning, HNSW index | 73.1% | **66.0%** | 5 ms |
| Hybrid (keyword + meaning) | 58.2% | **53.6%** | 366 ms |
| Keyword (Postgres full-text) | 9.8% | **4.1%** | 352 ms |

- **Hybrid search lost.** It is often recommended as the safe default. Here the keyword side is so weak
  that mixing it in pushes good results down.
- **Finding one passage is easy, finding both is not.** The HNSW search has at least one of the two in
  its top 10 for 96.7% of the 7,405 questions, and both for 66.0%.
- **The index costs 1.6 points and is about 20 times faster** than comparing with every passage.
- **More context did not give better answers.** Five passages instead of three nearly doubled the wait
  for the first word, with no measurable gain in answer quality.

Times are from the evaluation machine (Ryzen 7 7700) and leave out turning the question into a vector.
Method, reproduction steps, answer quality and limits: [`docs/evaluation.md`](docs/evaluation.md).

![Eval lab: quality by cutoff, quality against speed, and results by question type](docs/img/eval-lab.png)

## What you can do in the demo

- **Search**: run a question with each method and see at which rank each needed passage was found.
- **Ask**: get a short answer, streamed as it is written, with links to the passages it cites. An answer
  without valid citations is shown as unsupported.
- **Eval lab**: compare the stored runs, and open any run to read the questions it missed.

![Ask: a cited answer next to the passages it used](docs/img/ask.png)

## Speed on the live server

Measured on 2026-12-27 from outside, as one visitor, on the 4-core server:

| | Median | Range |
|---|---|---|
| Search by meaning, on the server | 51 ms | 20 to 90 ms (20 searches) |
| Hybrid search, on the server | 247 ms | 100 to 1,013 ms (20 searches) |
| Ask: first word of the answer | 8.1 s | 4.8 to 11.4 s (8 answers) |

The model writes about 15 tokens per second. Most of the wait is the CPU reading the passages, which is why
the demo shows them first. All results: [`docs/vps-measurements.md`](docs/vps-measurements.md).

## Architecture

```mermaid
flowchart LR
  browser(["Browser"]) -->|HTTPS| web
  subgraph edge["edge network"]
    web["web: Next.js 16<br/>UI, allowlisted /api proxy, nonce CSP"]
  end
  subgraph backend["backend network"]
    api["api: NestJS 11<br/>validation, limits, one generation at a time"]
    ml["ml: FastAPI<br/>bge-small on ONNX Runtime"]
    llm["llm: llama.cpp<br/>granite-4.0-micro, 3B, Q4"]
    db[("Postgres 17 + pgvector<br/>text index, HNSW, stored runs")]
  end
  offline["ml-cli on the dev machine<br/>embeds, evaluates, exports a bundle"]
  web --> api
  api -->|retrieve| ml
  api -->|"prompt, streamed tokens"| llm
  api -->|read-only| db
  ml -->|read-only| db
  offline -.->|"checksummed data release"| db
```

Evaluation never runs on the server. The dev machine produces the vectors and stored runs and packs them
in a checksummed bundle. The server verifies it, loads it into a new schema and then switches to it, so
search stays up and the previous release can be restored.

| Choice | Why | Record |
|---|---|---|
| Python owns search, NestJS owns the public API | the evaluation measures the same code that serves visitors | ADR-001, ADR-037 |
| pgvector, not a separate vector database | one database for text, vectors and results | ADR-004 |
| ONNX Runtime for the live embedder | no PyTorch on a server with 7.7 GB of RAM | ADR-027 |
| Own metrics, checked against `ranx` | a run fails if the two disagree by more than 1e-9 | ADR-010 |
| No LLM as judge | another model's opinion is not a measurement; the limits of the metrics are stated | ADR-011 |
| Limits and one generation slot in memory | one server and one API process need no queue service | ADR-018, ADR-021 |
| Images built in CI, pinned by digest | a deploy is a commit; the server builds nothing | ADR-050 |

All 55 decisions, with the rejected options: [`docs/decisions.md`](docs/decisions.md). What broke and why:
[`docs/lessons.md`](docs/lessons.md).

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

Over 2,400 automated tests run in GitHub Actions on every push.

| Layer | Tests | Command |
|---|---|---|
| Python: ingest, search, metrics, data releases (unit, and against a real Postgres) | 1,083 | `make test-ml` |
| API: unit, and HTTP with faked services | 470 + 171 | `make test-api` |
| API against a real database | 75 | `make up ingest test-api-int` |
| Web: components, proxy, color contrast | 608 | `make test-web` |
| Browser journeys and accessibility (Playwright, axe) | 63 | `make up ingest e2e` |

CI also scans for secrets, vulnerable packages and images, and licenses. A separate gate fails when a
change lowers search quality on a fixed set of 100 questions. CI tests Ask with a fake model server; the
real model was evaluated on 200 questions on the dev machine.

## Limits

- The two-step questions remain the weak spot: on the larger set, the HNSW search finds both passages for
  58.6% of them, against 95.4% for comparison questions. A second search based on the first result is
  planned and not built.
- The live demo searches the 19,327 passages. The larger set is there as stored results.
- The model has 3 billion parameters. It can be wrong, and a crafted question can steer what it says.

Deployment: [`docs/deploy.md`](docs/deploy.md). Security: [`docs/threat-model.md`](docs/threat-model.md).

## Data and licenses

Code: MIT ([LICENSE](LICENSE)). Data: HotpotQA (Yang et al., 2018), CC BY-SA 4.0, with
Wikipedia text (CC BY-SA); the fixture and its attribution are in
[`data/fixtures/ci/`](data/fixtures/ci/ATTRIBUTION.md). Every dependency is listed with its
license in [`docs/oss-bom.md`](docs/oss-bom.md).

This setting (a pool of merged validation paragraphs) is neither HotpotQA's official
distractor setting nor fullwiki; numbers here are not comparable with the leaderboards.

## Privacy

Questions travel in POST bodies, never in URLs (shareable links carry a HotpotQA id only).
The app stores no question text and no IP addresses; the
reverse proxy in front of the live demo keeps its own access log, which holds IPs and URLs. Logs hold method, path, status,
timings and a client hash with a salt that rotates daily.
