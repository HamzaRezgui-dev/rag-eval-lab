# Open source bill of materials

Every tool, library, model and dataset used by rag-eval-lab, with license and source.
Versions marked "to pin at implementation" must be pinned to an exact version (or commit
hash / image digest) when the dependency is added, and this file updated.
Verify each license again at implementation time; flags are listed at the bottom.

License and vulnerability scans in CI, and what each one covers:
- npm (api, web): `trivy fs` (vulnerabilities + licenses, from the lockfiles and the
  installed node_modules) and `npm audit --omit=dev`.
- Python (ml): `pip-audit` (vulnerabilities, from the hash-locked requirements) and
  `pip-licenses` (licenses, allowlist). `trivy fs` does not cover the Python
  dependencies here: it does not read uv-compiled `requirements*.lock` files.
- Images: `trivy image` on all six built images (OS packages and bundled binaries). One dated
  waiver: Go advisories in dbmate, migrate image only (ADR-052).
- `license-checker` is not used (Trivy covers npm licenses).

## Runtime services and infrastructure

| Component | Use | License | Version | Source |
|---|---|---|---|---|
| PostgreSQL | main database | PostgreSQL License | 17.12 (inside the pgvector image below) | https://www.postgresql.org |
| pgvector | vector type, HNSW index | PostgreSQL License | image `pgvector/pgvector:0.8.7-pg17-bookworm@sha256:b513c485...bd8fd` (M1) | https://github.com/pgvector/pgvector |
| dbmate | SQL migrations (one-shot `migrate`) | MIT | image `amacneil/dbmate:2.38.2@sha256:fb4fe7ca...e909` (M1) | https://github.com/amacneil/dbmate |
| llama.cpp (`llama-server`) | LLM inference server | MIT | image `ghcr.io/ggml-org/llama.cpp:server-b13119@sha256:e8da32ac...dd41` (M4, ADR-040) | https://github.com/ggml-org/llama.cpp |
| Ollama | documented fallback runtime for local dev only | MIT | to pin if used | https://github.com/ollama/ollama |
| Node.js | runtime for `api` and `web` | MIT | image `node:24.23.0-bookworm-slim@sha256:f3690d9d...b48f` (M1) | https://nodejs.org |
| Python | runtime for `ml` | PSF-2.0 | image `python:3.12.16-slim-bookworm@sha256:44cf1793...e8c64` (M1) | https://www.python.org |
| Docker Engine, Docker Compose | containers, local stack | Apache-2.0 | Engine >= 24 with Compose v2 (tested with Engine 29.7.2) | https://github.com/moby/moby, https://github.com/docker/compose |
| Coolify | deployment platform (hosting exception, not a runtime dependency) | Apache-2.0 | v4 (owner's instance) | https://github.com/coollabsio/coolify |
| Traefik | reverse proxy managed by Coolify | MIT | managed by Coolify | https://github.com/traefik/traefik |

## Backend `api` (NestJS, TypeScript)

Exact versions in `apps/api/package-lock.json` (committed). Production dependency tree
(140 packages since M3): MIT, ISC, BSD-3-Clause, Apache-2.0, 0BSD and Python-2.0
(`argparse`, via js-yaml, via @nestjs/swagger) only.

| Library | License | Version | Source |
|---|---|---|---|
| TypeScript (dev) | Apache-2.0 | 6.0.3 (7.x not yet supported by ts-jest and typescript-eslint) | https://github.com/microsoft/TypeScript |
| @nestjs/core, common, platform-express | MIT | 11.2.12 (12.x is ESM-only, see decisions.md) | https://github.com/nestjs/nest |
| @nestjs/throttler | MIT | 6.8.0 | https://github.com/nestjs/throttler |
| @nestjs/testing (dev) | MIT | 11.2.12 | https://github.com/nestjs/nest |
| @nestjs/swagger | MIT | 11.4.8 (M3: generates the committed `apps/api/openapi.json`; no Swagger UI is served) | https://github.com/nestjs/swagger |
| swagger-ui-dist, @scarf/scarf (transitive, via @nestjs/swagger) | Apache-2.0 | 5.34.1, via swagger-ui-dist | https://github.com/swagger-api/swagger-ui |
| @nestjs/config | MIT | not used (plain env parsing in `config.ts`) | https://github.com/nestjs/config |
| class-validator | MIT | 0.15.1 | https://github.com/typestack/class-validator |
| class-transformer | MIT | 0.5.1 | https://github.com/typestack/class-transformer |
| pg (node-postgres) | MIT | 8.23.1 | https://github.com/brianc/node-postgres |
| nestjs-pino, pino, pino-http | MIT | 5.3.2, 10.4.0, 11.0.0 | https://github.com/iamolegga/nestjs-pino, https://github.com/pinojs/pino |
| reflect-metadata, rxjs | Apache-2.0 | 0.2.2, 7.8.2 | https://github.com/rbuckton/reflect-metadata, https://github.com/ReactiveX/rxjs |
| Jest, ts-jest (dev) | MIT | 30.5.2, 29.4.15 | https://github.com/jestjs/jest, https://github.com/kulshekhar/ts-jest |
| supertest (dev) | MIT | 7.3.2 | https://github.com/ladjs/supertest |
| ESLint, @eslint/js, typescript-eslint (dev) | MIT | 9.39.5, 9.39.5, 8.74.0 | https://github.com/eslint/eslint |
| Prettier (dev) | MIT | 3.10.2 | https://github.com/prettier/prettier |

## Frontend `web` (Next.js, TypeScript)

Exact versions in `apps/web/package-lock.json` (committed).

| Library | License | Version | Source |
|---|---|---|---|
| Next.js | MIT | 16.5.2 | https://github.com/vercel/next.js |
| React, React DOM | MIT | 19.3.1 | https://github.com/facebook/react |
| Figtree (`@fontsource-variable/figtree`), body font, self-hosted (license text served at `/licenses/`) | OFL-1.1 | 6.0.0 | https://github.com/fontsource/font-files |
| Gabarito (`@fontsource-variable/gabarito`), heading font, self-hosted (license text served at `/licenses/`) | OFL-1.1 | 6.0.0 | https://github.com/fontsource/font-files |
| sharp + libvips (optional dependency of next, unused: `images.unoptimized`) | Apache-2.0 (sharp), LGPL-3.0-or-later (libvips binaries) | 0.35.6 | https://github.com/lovell/sharp |
| caniuse-lite (browser data used by the Next.js build) | CC-BY-4.0 (data) | via next | https://github.com/browserslist/caniuse-lite |
| eslint-config-next (dev) | MIT | 16.5.2 | https://github.com/vercel/next.js |
| Vitest, Vite (dev) | MIT | 5.1.2, 8.4.1 | https://github.com/vitest-dev/vitest, https://github.com/vitejs/vite |
| TypeScript, ESLint, Prettier (dev) | Apache-2.0, MIT, MIT | 6.0.3, 9.39.5, 3.10.2 | see api |
| Testing Library: @testing-library/react, /dom, /user-event (dev, M3) | MIT | 16.3.3, 10.4.2, 14.6.14 | https://github.com/testing-library |
| jsdom (dev, M3; component tests) | MIT | 31.0.1 | https://github.com/jsdom/jsdom |
| openapi-typescript | MIT | not used: the M3 contract test validates hand-written types against `apps/api/openapi.json` with a small in-repo validator (decisions.md, M3 web notes) | https://github.com/openapi-ts/openapi-typescript |
| Recharts (optional) | MIT | not used: the dashboard's bars are plain CSS | https://github.com/recharts/recharts |

M3 dev dependencies pull 40 packages in total, licenses checked in `node_modules` at
install: MIT (33), Apache-2.0 (aria-query, xml-name-validator), BSD-2-Clause (entities,
webidl-conversions), BSD-3-Clause (tough-cookie), ISC (saxes), BlueOak-1.0.0 (lru-cache
11, already in the tree before). None reach the image (dev only).

## End-to-end tests `e2e`

| Tool | License | Version | Source |
|---|---|---|---|
| Playwright (@playwright/test) | Apache-2.0 | 1.65.2 | https://github.com/microsoft/playwright |
| Playwright image (with its browser builds) | Apache-2.0 (image); browsers under their own OSS licenses | `mcr.microsoft.com/playwright:v1.65.2-noble@sha256:d25b33f3...d2e5` | https://github.com/microsoft/playwright |
| @axe-core/playwright (dev, M3; accessibility checks) | MPL-2.0 | 4.14.1 | https://github.com/dequelabs/axe-core-npm |
| axe-core (dependency of the above) | MPL-2.0 (its LICENSE-3RD-PARTY.txt lists one bundled MIT component) | 4.14.1 | https://github.com/dequelabs/axe-core |

Licenses checked in the installed `package.json` and LICENSE files (2026-12-07). MPL-2.0
is file-level copyleft: it applies to changes to axe's own files, not to tests that call
it, and nothing from `e2e/` ships in an image.

## ML and eval service `ml` (Python)

Two images (ADR-027): `ml-serve` (deployed: FastAPI, Uvicorn, Pydantic, psycopg,
pgvector adapter, numpy, ONNX Runtime, tokenizers, huggingface_hub) and `ml-cli` (dev
and CI only: everything below, including PyTorch, transformers, sentence-transformers,
ranx, pandas, pyarrow). No torch in production.

Exact versions with hashes in `apps/ml/requirements*.lock` (compiled with uv 0.13.13
from `requirements*.in`, installed with `pip install --require-hashes`).

| Library | License | Version | Source |
|---|---|---|---|
| FastAPI | MIT | 0.165.1 (M1) | https://github.com/fastapi/fastapi |
| Starlette (via FastAPI) | BSD-3-Clause | 1.10.0 | https://github.com/Kludex/starlette |
| opentelemetry-api (via FastAPI; API only, no SDK or exporter, so a no-op) | Apache-2.0 | 1.46.1 | https://github.com/open-telemetry/opentelemetry-python |
| Uvicorn | BSD-3-Clause | 0.55.0 (M1) | https://github.com/encode/uvicorn |
| Pydantic | MIT | 2.14.4 (M1) | https://github.com/pydantic/pydantic |
| psycopg 3 (+ psycopg-binary, psycopg-pool) | LGPL-3.0-only (OSI approved; used as an unmodified library) | 3.3.9, 3.3.9, 3.3.3 (M1) | https://github.com/psycopg/psycopg |
| anyio, click, h11, idna, annotated-types, typing-extensions, typing-inspection, annotated-doc | MIT / BSD-3-Clause / PSF-2.0 | see lock | PyPI |
| pytest (dev) | MIT | 9.2.0 | https://github.com/pytest-dev/pytest |
| Ruff (dev) | MIT | 0.17.6 | https://github.com/astral-sh/ruff |
| httpx (dev, for FastAPI's TestClient) | BSD-3-Clause | 0.29.0 | https://github.com/encode/httpx |
| pyarrow (fixture builder; ml-cli for the dataset Parquet) | Apache-2.0 | 26.0.1 (>= 14.0.1, SC-7) | https://github.com/apache/arrow |
| uv (lock compilation only: `make lock`, `apps/ml/Dockerfile.uv`) | MIT OR Apache-2.0 | 0.13.13, image `ghcr.io/astral-sh/uv:0.13.13@sha256:b22461f4...27af` copied into the pinned Python image | https://github.com/astral-sh/uv |
| pip-audit, pip-licenses (CI only, `requirements-ci.lock`) | Apache-2.0, MIT | 2.10.1, 6.0.1 | https://github.com/pypa/pip-audit, https://github.com/raimon49/pip-licenses |
| ONNX Runtime (CPU) | MIT | 1.32.0 (ml-serve and ml-cli; bge fp32) | https://github.com/microsoft/onnxruntime |
| tokenizers (HF, Rust) | Apache-2.0 | 0.23.3 (bge query/doc tokenization, token counts) | https://github.com/huggingface/tokenizers |
| optimum | Apache-2.0 | not used: the pinned bge revision ships `onnx/model.onnx` | https://github.com/huggingface/optimum |
| pgvector (Python adapter) | MIT | 0.5.1 | https://github.com/pgvector/pgvector-python |
| PyTorch (CPU wheels, ml-cli only) | BSD-3-Clause (PyPI metadata lists bundled third-party licenses: Apache-2.0, BSD-2/3, BSL-1.0, ISC, MIT, Zlib) | 2.15.0+cpu from download.pytorch.org/whl/cpu, hash-locked; not auditable by pip-audit (not on PyPI) | https://github.com/pytorch/pytorch |
| transformers (ml-cli only) | Apache-2.0 | 5.26.0 (ModernBERT for granite r2) | https://github.com/huggingface/transformers |
| sentence-transformers (ml-cli only) | Apache-2.0 | 6.3.0 | https://github.com/UKPLab/sentence-transformers |
| huggingface_hub, hf-xet (dependencies of tokenizers; our downloads use the stdlib, `ml fetch`) | Apache-2.0 | 2.6.0, 1.8.0 | https://github.com/huggingface/huggingface_hub |
| pandas (ml-cli, via ranx) | BSD-3-Clause | 3.1.2 | https://github.com/pandas-dev/pandas |
| numpy | BSD-3-Clause AND 0BSD AND MIT AND Zlib AND CC0-1.0 (bundled components) | 2.5.5 | https://github.com/numpy/numpy |
| ranx (ml-cli only) | MIT | 0.3.21; pulls (licenses as reported by pip-licenses on the ml-cli venv) numba (BSD), llvmlite (BSD-2-Clause AND Apache-2.0 WITH LLVM-exception), scipy (BSD), ir-datasets (MIT), seaborn (BSD), matplotlib (matplotlib license, PSF-based), pillow (MIT-CMU), fastparquet (Apache-2.0), orjson (MPL-2.0 AND (Apache-2.0 OR MIT)), lz4 (BSD), cbor2, rich, tabulate (MIT) | https://github.com/AmenRa/ranx |
| Further ml-cli transitive dependencies named in the M2 review (checked with `pip show` and pip-licenses in the ml-cli image) | kernels: Apache-2.0 (required by transformers); scikit-learn: BSD-3-Clause (sentence-transformers); safetensors: Apache Software License classifier, no SPDX field (transformers); cloudpickle: BSD-3-Clause (joblib); lxml: BSD-3-Clause (ir_datasets); certifi: MPL-2.0 (httpcore, httpx, requests) | 0.19.1, 1.9.1, 0.8.0, 3.1.3, 6.2.1, 2026.11.20 | PyPI |
| HotpotQA evaluation script `hotpot_evaluate_v1.py` (answer normalization, EM, F1), ported into `apps/ml/src/rag_eval_ml/eval/genmetrics.py`, not a dependency | Apache-2.0 (GitHub license API, `LICENSE.txt` of hotpotqa/hotpot, checked 2026-12-12) | commit `fa3a36370899e1d85822de61e58c85ea19993154` (last change of the file); results cross-checked against it once (lessons.md) | https://github.com/hotpotqa/hotpot |
| Typer (CLI) | MIT | not used: the CLI uses argparse (stdlib) | https://github.com/fastapi/typer |
| bm25s (eval-only reference) | MIT | to pin in M3 | https://github.com/xhluca/bm25s |
| mypy | MIT | not used yet | https://github.com/python/mypy |

## Models (weights from the Hugging Face Hub, downloaded anonymously, pinned by commit)

| Model | Use | License | Pin | Source |
|---|---|---|---|---|
| ibm-granite/granite-4.0-micro-GGUF, file Q4_K_M (~2.1 GB) | generator (live) | Apache-2.0 | commit + sha256, to pin at implementation | https://huggingface.co/ibm-granite/granite-4.0-micro-GGUF |
| Generator fallback candidates (ADR-028, only if the 3B fails the memory/latency rule): ibm-granite/granite-4.0-1b, Qwen/Qwen3-1.7B, HuggingFaceTB/SmolLM2-1.7B-Instruct | generator (live, fallback) | expected Apache-2.0 for all three, **to verify on the model cards** | commit + sha256, to pin if used | https://huggingface.co/ibm-granite, https://huggingface.co/Qwen, https://huggingface.co/HuggingFaceTB |
| BAAI/bge-small-en-v1.5 (384 dims), `onnx/model.onnx` fp32 (+ `model.safetensors` for the parity test) | primary embedder (live + eval; same ONNX file for ingest and query) | MIT | commit `5c38ec7c405ec4b44b94cc5a9bb96e735b38267a`; ONNX sha256 `828e1496...0cf35`, every file in `apps/ml/src/rag_eval_ml/pins.py` | https://huggingface.co/BAAI/bge-small-en-v1.5 |
| ibm-granite/granite-embedding-small-english-r2 (384 dims, ModernBERT) | comparison embedder (eval only, torch, offline) | Apache-2.0 | commit `2ab6fa8ea2d674564defd37171ae19079b864b33`; safetensors sha256 `dcbfaf2e...9ebb5f` (no `.bin` pinned) | https://huggingface.co/ibm-granite/granite-embedding-small-english-r2 |
| ibm-granite/granite-4.0-micro, `tokenizer.json` only | generator tokenizer for `chunk.n_tokens_gen` (the GGUF is pinned in M4) | Apache-2.0 | commit `56111ae135df9c53a78c99028e7bc24035a9e979`, sha256 `e2bad664...599253` | https://huggingface.co/ibm-granite/granite-4.0-micro |
| ibm-granite/granite-embedding-reranker-english-r2 | cross-encoder reranker for `hybrid_rerank` (ml-cli only, offline; never in ml-serve or its lock, ADR-027). 149M parameters (model card), ModernBertForSequenceClassification, one logit | Apache-2.0 (verified 2026-12-06: model card `license: apache-2.0` and Hub API `cardData.license` at the pinned commit) | commit `d09d3d6971b689bf9c23839e45a470874d46e13a`; `model.safetensors` 598,436,708 B sha256 `e72c8f70...6090e6` (all five files in `pins.py`) | https://huggingface.co/ibm-granite/granite-embedding-reranker-english-r2 |
| vectara/hallucination_evaluation_model (HHEM-2.1-Open), `model.safetensors` only | faithfulness score of generated answers (ml-cli only, offline, gen eval). Loaded by our own loader (`apps/ml/src/rag_eval_ml/hhem.py`): no remote code, the repo's `.py` files are never downloaded. 113 tensors, 109,630,082 parameters (counted from the safetensors header), flan-t5-base encoder + 2-label head | Apache-2.0 (verified 2026-12-12: card `license: apache-2.0` and Hub API `cardData.license` at the pinned commit; not gated, anonymous download works) | commit `de9a5e6ba9ba49531a022dba17e35ffeb2a6fad8`; `model.safetensors` 438,535,352 B sha256 `634de18a...d31e72` | https://huggingface.co/vectara/hallucination_evaluation_model |
| google/flan-t5-base, `config.json` + tokenizer files only (no weights) | architecture config and tokenizer of HHEM's encoder | Apache-2.0 (verified 2026-12-12: Hub API `cardData.license` at the pinned commit) | commit `7bcac572ce56db69c1ea7c8af255c5d7c9672fc2` (`main` on 2026-12-12, also what the upstream HHEM code resolved in the parity run); five files with sha256 in `pins.py` | https://huggingface.co/google/flan-t5-base |

## Datasets

| Dataset | Use | License | Pin | Source |
|---|---|---|---|---|
| HotpotQA, `distractor` config, validation split | corpus, questions, gold labels | CC BY-SA 4.0 | revision `1908d6afbbead072334abe2965f91bd2709910ab`, file `distractor/validation-00000-of-00001.parquet` (27,452,575 bytes), sha256 `c20b638ca82b21d04fe12e14ff417ad05153d4d215a65de54497fca4e972f7c6`. M1 built the committed `ci` fixture from it; M2 downloads it with `ml fetch` (never committed) for `dev2000` and `full` | https://huggingface.co/datasets/hotpotqa/hotpot_qa, project page https://hotpotqa.github.io |
| Wikipedia text (inside HotpotQA paragraphs) | corpus text | CC BY-SA (Wikipedia terms) | via HotpotQA | https://en.wikipedia.org |
| kubernetes/website docs (stretch only) | second corpus | CC BY 4.0 (docs content) | commit, to pin if used | https://github.com/kubernetes/website |

Attribution text (UI footer, fixture folder, any data dump): "Questions and paragraphs
from HotpotQA (Yang et al., 2018), licensed CC BY-SA 4.0; paragraph text from Wikipedia,
CC BY-SA. Modified: paragraphs deduplicated and merged into a single pool."

Release bundles (M5, ADR-022, ADR-051; `ml bundle export`) redistribute this data plus
data derived from it (bge vectors, token counts, eval runs incl. generated answers)
under CC BY-SA 4.0: every bundle holds `LICENSE` (license name and URL, and that the
MIT code license does not apply) and `NOTICE` (the attribution above, source and
revision, "Modified: deduplicated", the derived data listed); the importer refuses a
bundle whose NOTICE lacks the CC BY-SA 4.0 notice (LIC-1). Release notes on GitHub
repeat the attribution (`docs/deploy.md` step 11.2). The bundle code uses only the
Python standard library (`tarfile`, `gzip`, `zlib`, `hashlib`) and psycopg, pydantic and
numpy already listed above: no new dependency.

## Planned for M7 (ADR-045; not built, verify every row at implementation)

| Component | Use | License | Pin | Source |
|---|---|---|---|---|
| nginx (unprivileged image) | `wiki-egress` reverse proxy, fixed upstream en.wikipedia.org | BSD-2-Clause (nginx); image Dockerfiles Apache-2.0 | image digest to pin at implementation | https://nginx.org, https://github.com/nginxinc/docker-nginx-unprivileged |
| MediaWiki Action API, en.wikipedia.org | live search and intro extracts for the fallback; no key, no account | service (MediaWiki software GPL-2.0-or-later); content CC BY-SA 4.0 | n/a; Wikimedia User-Agent and rate-limit policy to verify at build | https://www.mediawiki.org/wiki/API:Main_page |
| Wikipedia text in recorded cassettes (`eval/cassettes/wiki/`) | replayable eval and CI | CC BY-SA 4.0, attribution file next to the cassettes | recording date and revision ids in each file | https://en.wikipedia.org |
| Wikidata facts (only if Hamza picks this source for `ooc-recent`) | post-2017 question set, queried once on the dev machine | CC0 1.0 | query text, date and QIDs committed with the set | https://query.wikidata.org |

## CI, quality and security tooling

| Tool | License | Version | Source |
|---|---|---|---|
| GitHub Actions (free tier, public repo; hosting exception) | service | n/a | https://github.com/features/actions |
| GitHub Container Registry (public images; hosting exception, deploy-time only, ADR-023) | service | n/a | https://ghcr.io |
| GitHub Releases (release bundles of CC BY-SA data; hosting exception, deploy-time only, ADR-022) | service | n/a | https://docs.github.com/repositories/releasing-projects-on-github |
| llama-bench (part of llama.cpp, run as `llama bench`; VPS measurement only, ADR-054) | MIT | b13119, the upstream `server` image our llm image copies from, same digest | https://github.com/ggml-org/llama.cpp |
| actions/checkout, setup-node, setup-python, upload-artifact, cache | MIT | v7.0.1, v7.2.0, v7.1.0, v7.0.2, v6.1.0, pinned by commit SHA in `ci.yml` | https://github.com/actions |
| docker/build-push-action, setup-buildx-action | Apache-2.0 | not used in M1 (`docker compose build`) | https://github.com/docker |
| Trivy | Apache-2.0 | 0.77.0, image `aquasec/trivy@sha256:6c905f47...4a36` | https://github.com/aquasecurity/trivy |
| gitleaks | MIT | v8.30.1, image `zricethezav/gitleaks@sha256:c00b6bd0...b7f` (binary, no license key) | https://github.com/gitleaks/gitleaks |
| actionlint (local workflow validation) | MIT | 1.7.12, image `rhysd/actionlint@sha256:b1934ee5...5667` | https://github.com/rhysd/actionlint |
| pip-audit | Apache-2.0 | 2.10.1 | https://github.com/pypa/pip-audit |
| pip-licenses | MIT | 6.0.1 | https://github.com/raimon49/pip-licenses |
| license-checker | BSD-3-Clause | not used: npm licenses are covered by `trivy fs` (license scanner) over installed node_modules | https://github.com/davglass/license-checker |
| Dependabot (GitHub, free) | service | `.github/dependabot.yml` | https://docs.github.com/code-security/dependabot |
| k6 (load test, run by hand) | AGPL-3.0 | 2.4.0, image `grafana/k6:2.4.0@sha256:d41bb79c...a276` | https://github.com/grafana/k6 |
| ShellCheck (from the actionlint image) | GPL-3.0 | 0.11.0 | https://github.com/koalaman/shellcheck |
| Uptime Kuma (suggested monitor, on Hamza's machine) | MIT | not installed; pin when used | https://github.com/louislam/uptime-kuma |

## Flags and uncertainties

- CC BY-SA 4.0 and CC BY 4.0 are open data licenses, not OSI software licenses. They are
  allowed here (open, no key, no signup). ShareAlike applies to redistributed data
  (fixtures, DB dumps), not to the project code.
- LGPL (psycopg 3, and the libvips binaries of sharp, an unused optional dependency of
  next): OSI-approved, used unmodified as dynamically linked libraries. Trivy classifies
  LGPL as "restricted"; `trivy.yaml` lists these licenses as accepted, with this reason.
- caniuse-lite (used by the Next.js build) is CC-BY-4.0 data, not code.
- FastAPI 0.165 depends on `opentelemetry-api`: the API package only, no SDK and no
  exporter are installed, so it is a no-op and sends nothing.
- Next.js telemetry is disabled (`NEXT_TELEMETRY_DISABLED=1`) in the image build and CI.
- k6 (AGPL-3.0) and ShellCheck (GPL-3.0): unmodified tool images, not linked or shipped, so no
  obligation for project code. k6's usage report is switched off.
- numpy declares a compound license for bundled components (`BSD-3-Clause AND 0BSD AND
  MIT AND Zlib AND CC0-1.0`); CC0-1.0 is a public-domain dedication (FSF-free, not an
  OSI license). protobuf reports "3-Clause BSD License", tqdm "MPL-2.0 AND MIT",
  packaging "Apache-2.0 OR BSD-2-Clause". These exact strings are on the pip-licenses
  allowlist in CI.
- ml-cli image (3.1 GB, never deployed): torch, transformers, sentence-transformers,
  ranx and their dependency tree are in `apps/ml/requirements-cli.lock` with hashes.
  CI scans its licenses with pip-licenses (partial matching, because kiwisolver and
  matplotlib report full license texts, plus a deny list of source-available terms).
- hf-xet (Apache-2.0, native Rust extension) is in ml-serve through huggingface_hub,
  a dependency of tokenizers; our code never loads it (threat model SC-11).
- HHEM's own instructions use `trust_remote_code=True`. We do not (Hamza, 2026-12-10;
  threat model SC-14): `rag_eval_ml.hhem` rebuilds the model from transformers' own
  `T5EncoderModel` plus a linear head, and a committed fixture checks it against the
  upstream path (max |diff| 1.2e-7, lessons.md 2026-12-12). The upstream remote code was
  run exactly once, in an isolated throwaway container, to make that fixture. The card's
  front matter lists `extra_gated_fields`, but the Hub reports `gated: false` and the
  files download anonymously (checked 2026-12-12).
- Granite reranker r2: 149M parameters (model card, read 2026-12-06); downloaded
  anonymously (not gated). HHEM: 109.6M parameters (safetensors header, 2026-12-12).
- Hugging Face Hub downloads must work anonymously; confirm no model above is gated at
  pin time.
- Local dev tooling: the owner's machine uses Docker Desktop (proprietary). It is not a
  project dependency; the project must run on Docker Engine or Podman. See open question 6 in plan.md.
