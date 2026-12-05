# Open source bill of materials

Every tool, library, model and dataset used by rag-eval-lab, with license and source.
Versions marked "to pin at implementation" must be pinned to an exact version (or commit
hash / image digest) when the dependency is added, and this file updated.
Verify each license again at implementation time; flags are listed at the bottom.

License scan in CI: `license-checker` (npm), `pip-licenses` (Python),
`trivy fs --scanners license .`.

## Runtime services and infrastructure

| Component | Use | License | Version | Source |
|---|---|---|---|---|
| PostgreSQL | main database | PostgreSQL License | 17.x, to pin at implementation | https://www.postgresql.org |
| pgvector | vector type, HNSW index | PostgreSQL License | 0.8.x (image `pgvector/pgvector:<0.8.x>-pg17`), to pin at implementation | https://github.com/pgvector/pgvector |
| dbmate | SQL migrations | MIT | to pin at implementation | https://github.com/amacneil/dbmate |
| llama.cpp (`llama-server`) | LLM inference server | MIT | image `ghcr.io/ggml-org/llama.cpp:server-b<NNNN>`, build to pin at implementation (must support Granite 4.0) | https://github.com/ggml-org/llama.cpp |
| Ollama | documented fallback runtime for local dev only | MIT | to pin if used | https://github.com/ollama/ollama |
| Node.js | runtime for `api` and `web` | MIT | 24 LTS, to pin minor at implementation | https://nodejs.org |
| Python | runtime for `ml` | PSF-2.0 | 3.12.x, to pin at implementation | https://www.python.org |
| Docker Engine, Docker Compose | containers, local stack | Apache-2.0 | to pin at implementation | https://github.com/moby/moby, https://github.com/docker/compose |
| Coolify | deployment platform (hosting exception, not a runtime dependency) | Apache-2.0 | v4 (owner's instance) | https://github.com/coollabsio/coolify |
| Traefik | reverse proxy managed by Coolify | MIT | managed by Coolify | https://github.com/traefik/traefik |

## Backend `api` (NestJS, TypeScript)

| Library | License | Version | Source |
|---|---|---|---|
| TypeScript | Apache-2.0 | 5.x, to pin | https://github.com/microsoft/TypeScript |
| @nestjs/core, common, platform-express | MIT | 11.x, to pin | https://github.com/nestjs/nest |
| @nestjs/throttler | MIT | to pin | https://github.com/nestjs/throttler |
| @nestjs/swagger | MIT | to pin | https://github.com/nestjs/swagger |
| @nestjs/config | MIT | to pin | https://github.com/nestjs/config |
| class-validator | MIT | to pin | https://github.com/typestack/class-validator |
| class-transformer | MIT | to pin | https://github.com/typestack/class-transformer |
| pg (node-postgres) | MIT | 8.x, to pin | https://github.com/brianc/node-postgres |
| nestjs-pino, pino | MIT | to pin | https://github.com/iamolegga/nestjs-pino, https://github.com/pinojs/pino |
| Jest | MIT | to pin | https://github.com/jestjs/jest |
| supertest | MIT | to pin | https://github.com/ladjs/supertest |
| ESLint, Prettier | MIT | to pin | https://github.com/eslint/eslint, https://github.com/prettier/prettier |

## Frontend `web` (Next.js, TypeScript)

| Library | License | Version | Source |
|---|---|---|---|
| Next.js | MIT | latest stable at implementation, to pin | https://github.com/vercel/next.js |
| React, React DOM | MIT | version required by Next.js, to pin | https://github.com/facebook/react |
| openapi-typescript | MIT | to pin | https://github.com/openapi-ts/openapi-typescript |
| Recharts (optional, charts in dashboard) | MIT | to pin if used | https://github.com/recharts/recharts |
| Vitest (or Jest) | MIT | to pin | https://github.com/vitest-dev/vitest |
| Playwright | Apache-2.0 | to pin | https://github.com/microsoft/playwright |

## ML and eval service `ml` (Python)

Two images (ADR-027): `ml-serve` (deployed: FastAPI, Uvicorn, Pydantic, psycopg,
pgvector adapter, numpy, ONNX Runtime, tokenizers, huggingface_hub) and `ml-cli` (dev
and CI only: everything below, including PyTorch, transformers, sentence-transformers,
ranx, pandas, pyarrow). No torch in production.

| Library | License | Version | Source |
|---|---|---|---|
| ONNX Runtime (CPU) | MIT | to pin | https://github.com/microsoft/onnxruntime |
| tokenizers (HF, Rust) | Apache-2.0 | to pin | https://github.com/huggingface/tokenizers |
| optimum (only if the bge repo has no ONNX export at the pinned revision) | Apache-2.0 | to pin if used | https://github.com/huggingface/optimum |
| FastAPI | MIT | to pin | https://github.com/fastapi/fastapi |
| Uvicorn | BSD-3-Clause | to pin | https://github.com/encode/uvicorn |
| Pydantic, pydantic-settings | MIT | v2, to pin | https://github.com/pydantic/pydantic |
| psycopg 3 | LGPL-3.0 (OSI approved; used as an unmodified library) | to pin | https://github.com/psycopg/psycopg |
| pgvector (Python adapter) | MIT | to pin | https://github.com/pgvector/pgvector-python |
| PyTorch (CPU wheels) | BSD-3-Clause | to pin (CPU index download.pytorch.org/whl/cpu) | https://github.com/pytorch/pytorch |
| transformers | Apache-2.0 | to pin (must support ModernBERT for granite r2) | https://github.com/huggingface/transformers |
| sentence-transformers | Apache-2.0 | to pin | https://github.com/UKPLab/sentence-transformers |
| huggingface_hub | Apache-2.0 | to pin (anonymous downloads, no token) | https://github.com/huggingface/huggingface_hub |
| pyarrow | Apache-2.0 | to pin | https://github.com/apache/arrow |
| pandas | BSD-3-Clause | to pin | https://github.com/pandas-dev/pandas |
| numpy | BSD-3-Clause | to pin | https://github.com/numpy/numpy |
| ranx | MIT | to pin | https://github.com/AmenRa/ranx |
| httpx | BSD-3-Clause | to pin | https://github.com/encode/httpx |
| Typer (CLI) | MIT | to pin | https://github.com/fastapi/typer |
| bm25s (optional, eval-only reference, open question 10) | MIT | to pin if used | https://github.com/xhluca/bm25s |
| pytest | MIT | to pin | https://github.com/pytest-dev/pytest |
| Ruff | MIT | to pin | https://github.com/astral-sh/ruff |
| mypy | MIT | to pin | https://github.com/python/mypy |

## Models (weights from the Hugging Face Hub, downloaded anonymously, pinned by commit)

| Model | Use | License | Pin | Source |
|---|---|---|---|---|
| ibm-granite/granite-4.0-micro-GGUF, file Q4_K_M (~2.1 GB) | generator (live) | Apache-2.0 | commit + sha256, to pin at implementation | https://huggingface.co/ibm-granite/granite-4.0-micro-GGUF |
| Generator fallback candidates (ADR-028, only if the 3B fails the memory/latency rule): ibm-granite/granite-4.0-1b, Qwen/Qwen3-1.7B, HuggingFaceTB/SmolLM2-1.7B-Instruct | generator (live, fallback) | expected Apache-2.0 for all three, **to verify on the model cards** | commit + sha256, to pin if used | https://huggingface.co/ibm-granite, https://huggingface.co/Qwen, https://huggingface.co/HuggingFaceTB |
| BAAI/bge-small-en-v1.5 (384 dims), ONNX fp32 export | primary embedder (live + eval; same ONNX file for ingest and query) | MIT | commit + ONNX file sha256, to pin | https://huggingface.co/BAAI/bge-small-en-v1.5 |
| ibm-granite/granite-embedding-small-english-r2 (384 dims) | comparison embedder (eval) | Apache-2.0 | commit, to pin | https://huggingface.co/ibm-granite/granite-embedding-small-english-r2 |
| ibm-granite/granite-embedding-reranker-english-r2 | reranker (eval only, offline; not live on the VPS, ADR-027) | Apache-2.0 | commit, to pin | https://huggingface.co/ibm-granite/granite-embedding-reranker-english-r2 |
| vectara/hallucination_evaluation_model (HHEM-2.1-Open) | faithfulness (eval only, `trust_remote_code`) | Apache-2.0 | commit, to pin; remote code reviewed | https://huggingface.co/vectara/hallucination_evaluation_model |
| google/flan-t5-base (tokenizer/config pulled by HHEM) | dependency of HHEM | Apache-2.0 | commit, to pin | https://huggingface.co/google/flan-t5-base |

## Datasets

| Dataset | Use | License | Pin | Source |
|---|---|---|---|---|
| HotpotQA, `distractor` config, validation split | corpus, questions, gold labels | CC BY-SA 4.0 | dataset repo commit, to pin | https://huggingface.co/datasets/hotpotqa/hotpot_qa, project page https://hotpotqa.github.io |
| Wikipedia text (inside HotpotQA paragraphs) | corpus text | CC BY-SA (Wikipedia terms) | via HotpotQA | https://en.wikipedia.org |
| kubernetes/website docs (stretch only) | second corpus | CC BY 4.0 (docs content) | commit, to pin if used | https://github.com/kubernetes/website |

Attribution text (UI footer, fixture folder, any data dump): "Questions and paragraphs
from HotpotQA (Yang et al., 2018), licensed CC BY-SA 4.0; paragraph text from Wikipedia,
CC BY-SA. Modified: paragraphs deduplicated and merged into a single pool."

## CI, quality and security tooling

| Tool | License | Version | Source |
|---|---|---|---|
| GitHub Actions (free tier, public repo; hosting exception) | service | n/a | https://github.com/features/actions |
| GitHub Container Registry (public images; hosting exception, deploy-time only, ADR-023) | service | n/a | https://ghcr.io |
| GitHub Releases (release bundles of CC BY-SA data; hosting exception, deploy-time only, ADR-022) | service | n/a | https://docs.github.com/repositories/releasing-projects-on-github |
| llama-bench (part of llama.cpp, `full` image variant; VPS measurement only) | MIT | same build as llama-server | https://github.com/ggml-org/llama.cpp |
| actions/checkout, setup-node, setup-python, cache | MIT | pin to major or SHA | https://github.com/actions |
| docker/build-push-action, setup-buildx-action | Apache-2.0 | pin to major or SHA | https://github.com/docker |
| Trivy | Apache-2.0 | to pin | https://github.com/aquasecurity/trivy |
| gitleaks | MIT | to pin | https://github.com/gitleaks/gitleaks |
| pip-audit | Apache-2.0 | to pin | https://github.com/pypa/pip-audit |
| pip-licenses | MIT | to pin | https://github.com/raimon49/pip-licenses |
| license-checker | BSD-3-Clause | to pin | https://github.com/davglass/license-checker |
| k6 | AGPL-3.0 | to pin | https://github.com/grafana/k6 |

## Flags and uncertainties

- CC BY-SA 4.0 and CC BY 4.0 are open data licenses, not OSI software licenses. They are
  allowed here (open, no key, no signup). ShareAlike applies to redistributed data
  (fixtures, DB dumps), not to the project code.
- psycopg 3 is LGPL-3.0: fine for use as a dependency; noted for completeness.
- k6 is AGPL-3.0: used as a standalone tool only, no obligation for project code.
- HHEM requires `trust_remote_code=True`: pin the commit and review the code; eval only.
- Exact parameter counts of the granite reranker r2 and HHEM are to be read from the model
  cards at implementation (they feed the RAM budget).
- Hugging Face Hub downloads must work anonymously; confirm no model above is gated at
  pin time.
- Local dev tooling: the owner's machine uses Docker Desktop (proprietary). It is not a
  project dependency; the project must run on Docker Engine or Podman. See open question 6 in plan.md.
