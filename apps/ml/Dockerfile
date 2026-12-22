# ml-serve image (ADR-027: no torch) and, as target `cli`, the ml-cli image (torch,
# sentence-transformers, ranx; dev machine and CI only, never deployed; ADR-032).
# Build context: apps/ml, plus the named contexts `fixtures` = data/fixtures,
# `eval` = eval and (runtime target only) `releases` = releases (compose sets them; with
# plain docker build pass --build-context fixtures=../../data/fixtures
# --build-context eval=../../eval --build-context releases=../../releases).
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

# ml-cli dependencies: one hash-locked venv (serve + dev + cli). torch is the CPU build
# from the PyTorch index; every file still has to match a hash in the lock.
FROM base AS cli-deps
RUN python -m venv /opt/venv
ENV PATH=/opt/venv/bin:$PATH
COPY requirements-cli.lock .
RUN pip install --require-hashes --no-deps \
      --extra-index-url https://download.pytorch.org/whl/cpu -r requirements-cli.lock

# OS layer shared by ml-serve and ml-cli: patched packages, non-root user.
FROM base AS os
# Patch OS packages fixed after the pinned digest was built.
RUN apt-get update && apt-get upgrade -y --no-install-recommends \
 && rm -rf /var/lib/apt/lists/*
RUN groupadd --system --gid 10001 app \
 && useradd --system --uid 10001 --gid app --no-create-home --shell /usr/sbin/nologin app
ENV PATH=/opt/venv/bin:$PATH \
    PYTHONPATH=/app/src \
    FIXTURES_DIR=/app/data/fixtures \
    EVAL_DIR=/app/eval \
    RELEASES_DIR=/app/releases \
    BUNDLE_DIR=/bundles \
    OMP_NUM_THREADS=1 \
    TOKENIZERS_PARALLELISM=false
# Mount points of the model/dataset cache volume and of the release bundle volume,
# owned by the app user so a fresh named volume inherits that ownership.
RUN mkdir /cache /bundles && chown app:app /cache /bundles

FROM os AS runtime
COPY --from=deps /opt/venv /opt/venv
COPY src /app/src
COPY --from=fixtures ci /app/data/fixtures/ci
COPY --from=eval configs /app/eval/configs
# Committed release bundle hashes: the only sha256 values `ml bundle fetch|import` accept
# (threat model DB-4, ADR-051). Part of the reviewed commit, so part of the pinned image.
COPY --from=releases . /app/releases
USER app
EXPOSE 8000
HEALTHCHECK --interval=10s --timeout=3s --start-period=30s --retries=3 \
  CMD ["python", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/health/live', timeout=2)"]
ENTRYPOINT ["python", "-m", "rag_eval_ml"]
CMD ["serve"]
# Git SHA of the build (`git describe --always --dirty --abbrev=40`), recorded in eval
# runs as code_version. Last, so a new SHA does not invalidate earlier layers.
ARG CODE_VERSION=unknown
ENV CODE_VERSION=${CODE_VERSION}

# Test image: same runtime plus pytest/ruff and the tests. Never deployed.
FROM runtime AS test
COPY --from=test-deps /opt/venv /opt/venv
# The committed gate baseline, so test-ml runs the baseline tests instead of skipping them.
COPY --from=eval baselines /app/eval/baselines
COPY pyproject.toml /app/pyproject.toml
COPY tests /app/tests
COPY scripts /app/scripts
ENTRYPOINT ["python", "-m", "pytest"]
CMD []

# ml-cli: the cli venv (torch CPU, sentence-transformers, ranx, pyarrow, pytest) + the
# same source, fixtures and configs + tests. Never deployed. Models come from the
# read-only cache volume (MODELS_DIR), filled by `ml fetch` in a separate container.
FROM os AS cli
COPY --from=cli-deps /opt/venv /opt/venv
COPY pyproject.toml /app/pyproject.toml
COPY src /app/src
COPY --from=fixtures ci /app/data/fixtures/ci
COPY --from=eval configs /app/eval/configs
# The ci regression gate's baseline (`ml eval gate --baseline /app/eval/baselines/ci.json`).
COPY --from=eval baselines /app/eval/baselines
# gen200 question ids and the off-topic asks (`ml eval generation`, `ml eval relevance`).
COPY --from=eval samples /app/eval/samples
COPY tests /app/tests
COPY scripts /app/scripts
ENV MODELS_DIR=/cache \
    HF_HUB_OFFLINE=1 \
    TRANSFORMERS_OFFLINE=1 \
    HF_HUB_DISABLE_TELEMETRY=1 \
    HF_HOME=/tmp/hf \
    XDG_CACHE_HOME=/tmp \
    MPLCONFIGDIR=/tmp/mpl \
    IR_DATASETS_HOME=/tmp/ir_datasets \
    NUMBA_CACHE_DIR=/tmp/numba
USER app
ENTRYPOINT ["python", "-m", "rag_eval_ml"]
CMD ["--help"]
ARG CODE_VERSION=unknown
ENV CODE_VERSION=${CODE_VERSION}
