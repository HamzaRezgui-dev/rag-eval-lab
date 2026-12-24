# Developer shortcuts. Same commands as CI (.github/workflows/ci.yml).
# Needs Docker Engine >= 24 with Compose v2, and Node 24 for the api/web targets.
DOCKER ?= docker
COMPOSE ?= $(DOCKER) compose
WEB_PORT ?= 3000

.PHONY: lock up down ingest health test test-ml test-api test-api-int test-web e2e lint build compare-fts smoke measure loadtest shellcheck test-scripts

# Python locks: pinned uv (apps/ml/Dockerfile.uv) in the pinned Python image, so the
# result does not depend on the host. Existing pins are kept unless the .in file changes.
UV_IMAGE = rag-eval-lab/uv:0.13.13
# --torch-backend cpu: torch resolves from the PyTorch CPU index (no CUDA wheels); it only
# affects requirements-cli (the ml-cli image, ADR-032).
UV_FLAGS = --quiet --generate-hashes --python-version 3.12 \
  --python-platform x86_64-manylinux_2_28 --torch-backend cpu --custom-compile-command "make lock"
LOCKS = requirements requirements-dev requirements-tools requirements-ci requirements-cli

lock: ## recompile apps/ml/requirements*.lock (with hashes) from requirements*.in
	$(DOCKER) build -q -f apps/ml/Dockerfile.uv -t $(UV_IMAGE) apps/ml
	for f in $(LOCKS); do \
	  $(DOCKER) run --rm --user "$$(id -u):$$(id -g)" -v "$(CURDIR)/apps/ml:/w" $(UV_IMAGE) \
	    pip compile $(UV_FLAGS) --output-file $$f.lock $$f.in || exit 1; \
	done

up: ## build and start the stack (web on http://localhost:3000)
	$(COMPOSE) up -d --build --wait

down: ## stop everything and delete the database volume
	$(COMPOSE) --profile tools --profile test --profile e2e down -v

ingest: ## load the committed HotpotQA ci fixture (ops role)
	$(COMPOSE) run --rm --no-deps ops ingest --subset ci

health: ## /health of every service
	curl -fsS http://127.0.0.1:$(WEB_PORT)/healthz
	curl -fsS http://127.0.0.1:$(WEB_PORT)/api/health
	$(COMPOSE) exec -T api node -e "fetch('http://127.0.0.1:3001/health').then(async r => console.log(r.status, await r.text()))"
	$(COMPOSE) exec -T ml python -c "import urllib.request as u; print(u.urlopen('http://127.0.0.1:8000/health').read().decode())"
	$(COMPOSE) exec -T db pg_isready -U postgres -d rag

test: test-ml test-api test-web ## all unit and integration tests

TEST_PROJECT = rag-eval-lab-test

test-ml: ## pytest unit + integration on a throwaway Postgres (own compose project and volume, migrated from scratch)
	$(COMPOSE) -p $(TEST_PROJECT) --profile test run --rm --build ml-test; status=$$?; \
	  $(COMPOSE) -p $(TEST_PROJECT) --profile test down -v; exit $$status

test-api: ## Jest unit + supertest e2e (ml and db faked)
	cd apps/api && npm ci && npm test && npm run test:e2e

NODE_IMAGE ?= node:24.23.0-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f

test-api-int: ## api against real Postgres as api_ro (needs `make up ingest` or db + migrate + ingest); seeds test eval runs as ops
	cd apps/api && npm ci
	$(DOCKER) run --rm --network rag-eval-lab_backend \
	  -e PGHOST=db -e PGDATABASE=rag -e PGUSER=api_ro -e PGPASSWORD="$$API_RO_PASSWORD" \
	  -e SEED_PGUSER=ops -e SEED_PGPASSWORD="$$OPS_PASSWORD" \
	  -v "$(CURDIR)/apps:/apps" -w /apps/api $(NODE_IMAGE) \
	  npx jest --config test/jest-int.config.js

test-web: ## Vitest unit
	cd apps/web && npm ci && npm test

e2e: ## Playwright against the running stack (run `make up ingest` first)
	$(COMPOSE) --profile e2e run --rm --build e2e

lint: ## ruff, eslint, prettier, tsc
	$(COMPOSE) --profile test run --rm --build --no-deps --entrypoint ruff ml-test check --no-cache .
	$(COMPOSE) --profile test run --rm --no-deps --entrypoint ruff ml-test format --no-cache --check .
	cd apps/api && npm ci && npm run lint && npm run typecheck
	cd apps/web && npm ci && npm run lint && npm run typecheck
	cd e2e && npm ci && npm run lint && npm run typecheck
	$(COMPOSE) --profile gen config --format json | node .github/scripts/check-compose-llm.mjs
	$(PROD_LINT_ENV) $(COMPOSE) -f docker-compose.prod.yml --profile tools config --format json \
	  | node .github/scripts/check-compose-prod.mjs
	$(PROD_LINT_ENV) $(COMPOSE) -f docker-compose.prod.yml --profile tools config --format json \
	  | node .github/scripts/check-compose-llm.mjs
	node --test 'scripts/*.test.mjs' '.github/scripts/*.test.mjs'
	$(MAKE) shellcheck

# Placeholders so `config` can render docker-compose.prod.yml (never real values). WSLENV
# passes them to docker.exe on WSL; it is ignored elsewhere.
PROD_LINT_VARS = POSTGRES_PASSWORD RAG_OWNER_PASSWORD OPS_PASSWORD API_RO_PASSWORD ML_RO_PASSWORD
PROD_LINT_ENV = env $(foreach v,$(PROD_LINT_VARS),$(v)=lint-only) \
  LLM_API_KEY=xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx \
  WSLENV=$(subst $(eval) ,:,$(PROD_LINT_VARS)):LLM_API_KEY

SMOKE_URL ?= http://127.0.0.1:$(WEB_PORT)

smoke: ## post-deploy smoke (health, one search, one ask): make smoke SMOKE_URL=https://rag-eval-lab.hamzabuilds.dev
	node scripts/smoke.mjs $(SMOKE_URL) $(SMOKE_ARGS)

measure: ## latency of a deployed stack, one visitor's limits (docs/runbook.md): make measure SMOKE_URL=https://... MEASURE_ARGS="--label idle --out idle.json"
	node scripts/measure-prod.mjs $(SMOKE_URL) $(MEASURE_ARGS)

# k6 (AGPL-3.0) as a tool image, never linked or shipped. --network host: reaches a local
# stack on 127.0.0.1. Usage report off. RATE (per minute, max 25) and MINUTES are optional.
K6_IMAGE = grafana/k6:2.4.0@sha256:d41bb79cd8de5a7ad619b53570e3712633e8bff0937010a5c6c57a4747e7a276

loadtest: ## k6 smoke of /api/search at a low rate: make loadtest [SMOKE_URL=https://...] [SUBSET=ci]
	$(DOCKER) run --rm -i --network host --read-only --cap-drop ALL --security-opt no-new-privileges \
	  --memory 256m --cpus 1 -e K6_NO_USAGE_REPORT=true -e BASE_URL=$(SMOKE_URL) \
	  $(foreach v,SUBSET RATE MINUTES,$(if $($(v)),-e $(v)=$($(v)))) \
	  $(K6_IMAGE) run --quiet - < loadtest/search-smoke.js

# shellcheck from the actionlint image CI already uses.
ACTIONLINT_IMAGE = rhysd/actionlint:1.7.12@sha256:b1934ee5f1c509618f2508e6eb47ee0d3520686341fec936f3b79331f9315667

shellcheck: ## the shell scripts run on the VPS
	$(DOCKER) run --rm --entrypoint shellcheck -v "$(CURDIR):/repo:ro" -w /repo $(ACTIONLINT_IMAGE) -x scripts/*.sh

test-scripts: ## node tests of the deploy and measurement scripts
	node --test 'scripts/*.test.mjs' '.github/scripts/*.test.mjs'

build: ## build all images
	$(COMPOSE) build db migrate ml api web

compare-fts: ## AND vs OR FTS comparison on the ingested questions
	$(COMPOSE) exec -T ml python -m rag_eval_ml compare-fts --k 10
