# syntax=docker/dockerfile:1.7
# ml-serve image (ADR-027: no torch). Build context: apps/ml, plus the named context
# `fixtures` = data/fixtures (compose sets it; with plain docker build pass
# --build-context fixtures=../../data/fixtures).
FROM python:3.12.16-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64 AS base
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1
WORKDIR /app

FROM base AS deps
RUN python -m venv /opt/venv
ENV PATH=/opt/venv/bin:$PATH
COPY requirements.lock .
RUN pip install --require-hashes --no-deps -r requirements.lock

FROM deps AS test-deps
COPY requirements-dev.lock .
RUN pip install --require-hashes --no-deps -r requirements-dev.lock

FROM base AS runtime
# Patch OS packages fixed after the pinned digest was built.
RUN apt-get update && apt-get upgrade -y --no-install-recommends \
 && rm -rf /var/lib/apt/lists/*
RUN groupadd --system --gid 10001 app \
 && useradd --system --uid 10001 --gid app --no-create-home --shell /usr/sbin/nologin app
COPY --from=deps /opt/venv /opt/venv
ENV PATH=/opt/venv/bin:$PATH \
    PYTHONPATH=/app/src \
    FIXTURES_DIR=/app/data/fixtures \
    OMP_NUM_THREADS=1 \
    TOKENIZERS_PARALLELISM=false
COPY src /app/src
COPY --from=fixtures ci /app/data/fixtures/ci
USER app
EXPOSE 8000
HEALTHCHECK --interval=10s --timeout=3s --start-period=30s --retries=3 \
  CMD ["python", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/health/live', timeout=2)"]
ENTRYPOINT ["python", "-m", "rag_eval_ml"]
CMD ["serve"]

# Test image: same runtime plus pytest/ruff and the tests. Never deployed.
FROM runtime AS test
COPY --from=test-deps /opt/venv /opt/venv
COPY pyproject.toml /app/pyproject.toml
COPY tests /app/tests
COPY scripts /app/scripts
ENTRYPOINT ["python", "-m", "pytest"]
CMD []
