"""ml-serve HTTP API (internal network only; never proxied by web).

POST /retrieve serves the live configs `fts`, `dense` (bge, HNSW) and `hybrid` (RRF);
`hybrid_rerank` and `dense:granite` are evaluated offline only (ADR-027). Docs and
OpenAPI routes are disabled (EXP-3). Errors are fixed {code, message} bodies; request
input is never echoed or logged (EXP-8, PRIV-1).

Startup: the pinned bge ONNX model is loaded (files sha256-checked first) and warmed up
in a background thread, so liveness answers at once; then a few fixed dense searches warm
the HNSW index (`warm_up_dense`). /health stays 503 until the model is loaded and warm,
the database answers and a corpus can be served. dense/hybrid requests
before that get 503 `not_ready`; if the load fails (the loader does not retry) they get
422 `config_unavailable` with no Retry-After, like every other permanent state.
"""

from __future__ import annotations

import json
import logging
import threading
import time
import uuid
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from typing import Any, Literal, Protocol

import anyio
from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field
from starlette.exceptions import HTTPException as StarletteHTTPException

from rag_eval_ml.adapters.hotpotqa import HOTPOTQA_LICENSE
from rag_eval_ml.api.lane import Lane, LaneBusyError
from rag_eval_ml.config import Settings
from rag_eval_ml.retrieval.corpus import CorpusUnavailableError, ServedCorpus
from rag_eval_ml.retrieval.fts import Hit
from rag_eval_ml.retrieval.pg import (
    DatabaseUnavailableError,
    ModelNotReadyError,
    QueryTimeoutError,
)
from rag_eval_ml.text import QueryTooLongError, normalize_query

log = logging.getLogger("rag_eval_ml.api")

LIVE_CONFIGS = ("fts", "dense", "hybrid")
NEEDS_MODEL = ("dense", "hybrid")
OFFLINE_ONLY = ("hybrid_rerank", "dense:granite")
RETRY_5 = {"Retry-After": "5"}
HTTP_ERRORS = {
    404: ("not_found", "Not found."),
    405: ("method_not_allowed", "Method not allowed."),
}


class Retriever(Protocol):
    def search(
        self,
        query: str,
        k: int,
        question_id: str | None,
        config: str = "fts",
    ) -> tuple[list[Hit], dict[int, list[int]] | None, dict[str, float]]: ...

    def ping(self) -> bool: ...

    def served_corpus(self) -> ServedCorpus: ...

    def set_embedder(self, embedder: Any) -> None: ...


# Fixed warm-up searches, run once after the model has loaded and before /health reports
# ok. Measured cold start without them (lessons.md 2026-12-12, dev2000, OS page cache of
# the database files dropped): the first dense queries spent 482 to 491 ms, then 275 to
# 280 ms, then about 55 ms in the HNSW search, warm 15 to 25 ms; one cold first query
# took 2,037 ms and ran into the api's 2 s ml timeout. Generic questions, not dataset
# text; they are never logged (only counts and times).
WARMUP_QUERIES = (
    "Which film was released first?",
    "Who directed the movie and where was the director born?",
    "What is the capital city of the country where the band was formed?",
    "Which university did the American politician attend?",
    "In what year was the football club founded?",
    "What genus of plants includes the species?",
    "Which company owns the television network?",
    "Are both of the writers from the same country?",
)
WARMUP_BUDGET_S = 15.0


def warm_up_dense(retriever: Any) -> dict[str, Any]:
    """Runs WARMUP_QUERIES as dense k=3 searches, so the HNSW index pages the graph search
    touches are in memory before the first visitor's ask (and its 2 s timeout in api).
    Stops at the time budget or at the first error (no corpus, no vectors, database
    down): serving reports those itself, a warm-up never blocks readiness for longer."""
    t0 = time.perf_counter()
    times: list[float] = []
    skipped: str | None = None
    for query in WARMUP_QUERIES:
        if time.perf_counter() - t0 > WARMUP_BUDGET_S:
            skipped = "budget"
            break
        s = time.perf_counter()
        try:
            retriever.search(query, 3, None, "dense")
        except Exception as exc:  # noqa: BLE001 (serving reports the cause, not the warm-up)
            skipped = type(exc).__name__
            break
        times.append(round((time.perf_counter() - s) * 1000, 1))
    result: dict[str, Any] = {
        "event": "dense_warmed" if skipped is None else "dense_warmup_skipped",
        "queries": len(times),
        "ms": round((time.perf_counter() - t0) * 1000),
        "query_ms": times,
    }
    if skipped is not None:
        result["reason"] = skipped
    log.info(json.dumps(result))
    return result


def default_embedder_loader(settings: Settings) -> Callable[[], Any] | None:
    """The live query embedder: bge-small-en-v1.5 on ONNX Runtime fp32, from the
    read-only model cache (verified files only; HF_HUB_OFFLINE, telemetry off)."""
    if not settings.load_model:
        return None

    def load():
        from rag_eval_ml.embedders.onnx_embedder import OnnxEmbedder
        from rag_eval_ml.embedders.registry import BGE

        return OnnxEmbedder(settings.models_dir, BGE, settings.embed_threads)

    return load


class RetrieveRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    query: str = Field(min_length=1, max_length=1000)
    config: Literal["fts", "dense", "hybrid", "hybrid_rerank", "dense:granite"]
    k: int = Field(default=10, ge=1, le=20)
    rerankTopN: int | None = Field(default=None, ge=1, le=50)  # noqa: N815 (API field name)
    questionId: str | None = Field(default=None, pattern=r"^[0-9a-f]{24}$")  # noqa: N815


def error(status: int, code: str, message: str, headers: dict[str, str] | None = None):
    return JSONResponse({"code": code, "message": message}, status_code=status, headers=headers)


def create_app(
    settings: Settings | None = None,
    retriever: Retriever | None = None,
    embedder_loader: Callable[[], Any] | str | None = "default",
) -> FastAPI:
    """embedder_loader: "default" = bge ONNX if settings.load_model; None = no model
    (fts only, health does not wait for one); or a callable returning an embedder."""
    settings = settings or Settings.from_env()
    lane = Lane(settings.lane_concurrency, settings.lane_max_waiting, settings.lane_max_wait_s)
    loader = default_embedder_loader(settings) if embedder_loader == "default" else embedder_loader
    state: dict[str, Any] = {
        "retriever": retriever,
        # off: no model configured; loading -> ready | failed
        "model": "loading" if loader else "off",
        "models_loaded": [],
    }

    def load_model() -> None:
        t0 = time.perf_counter()
        try:
            embedder = loader()
            embedder.embed_queries(["warm up"])  # first inference allocates; do it now
            state["retriever"].set_embedder(embedder)
        except Exception as exc:  # noqa: BLE001 (reported by /health, never crashes serving)
            state["model"] = "failed"
            log.error(json.dumps({"event": "model_load_failed", "type": type(exc).__name__}))
            return
        log.info(
            json.dumps(
                {
                    "event": "model_loaded",
                    "model": embedder.spec.id,
                    "ms": round((time.perf_counter() - t0) * 1000),
                    "threads": getattr(embedder, "threads", None),
                }
            )
        )
        # Still "loading" (dense/hybrid 503 not_ready, /health 503) until the index is warm.
        warm_up_dense(state["retriever"])
        state["models_loaded"] = [embedder.spec.id]
        state["model"] = "ready"

    @asynccontextmanager
    async def lifespan(_: FastAPI) -> AsyncIterator[None]:
        pool = None
        if state["retriever"] is None:
            from rag_eval_ml.retrieval.pg import PgRetriever, open_pool

            pool = open_pool(settings)
            state["retriever"] = PgRetriever(pool, settings)
        if loader is not None:
            threading.Thread(target=load_model, name="model-load", daemon=True).start()
        try:
            yield
        finally:
            if pool is not None:
                pool.close()

    app = FastAPI(
        title="rag-eval-lab ml",
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
        lifespan=lifespan,
    )

    @app.middleware("http")
    async def access_log(request: Request, call_next):
        start = time.perf_counter()
        rid = request.headers.get("x-request-id") or str(uuid.uuid4())
        if len(rid) > 64:
            rid = rid[:64]
        status = 500
        try:
            try:
                response = await call_next(request)
            except Exception as exc:  # noqa: BLE001
                # Handled here, not by an Exception handler: Starlette's
                # ServerErrorMiddleware re-raises after its handler and uvicorn then logs
                # the full traceback, whose message can contain request input (PRIV-1).
                log.error(json.dumps({"event": "error", "type": type(exc).__name__}))
                response = error(500, "internal_error", "Internal error.")
            status = response.status_code
            response.headers["x-request-id"] = rid
            return response
        finally:
            # Path and status only: never the body (question text is not logged).
            log.info(
                json.dumps(
                    {
                        "event": "request",
                        "method": request.method,
                        "path": request.url.path,
                        "status": status,
                        "ms": round((time.perf_counter() - start) * 1000, 1),
                        "requestId": rid,
                    }
                )
            )

    @app.exception_handler(RequestValidationError)
    async def on_validation_error(_: Request, __: RequestValidationError):
        return error(422, "invalid_request", "Request validation failed.")

    @app.exception_handler(StarletteHTTPException)
    async def on_http_error(_: Request, exc: StarletteHTTPException):
        code, message = HTTP_ERRORS.get(exc.status_code, ("error", "Request failed."))
        return error(exc.status_code, code, message, dict(exc.headers or {}) or None)

    @app.get("/health/live")
    async def live() -> dict[str, str]:
        return {"status": "ok"}

    def readiness() -> dict[str, Any]:
        r: Retriever | None = state["retriever"]
        db_ok = False
        corpus: str | None = None
        problems: list[str] = []
        if r is not None:
            try:
                db_ok = bool(r.ping())
            except Exception:  # noqa: BLE001 (health reports, never raises)
                db_ok = False
            if db_ok:
                try:
                    corpus = r.served_corpus().subset
                except CorpusUnavailableError as exc:
                    problems.append(f"corpus_{exc.reason}")
                except Exception:  # noqa: BLE001
                    problems.append("corpus_unknown")
        if not db_ok:
            problems.append("db")
        if state["model"] in ("loading", "failed"):
            problems.append(f"model_{state['model']}")
        configs = config_states(r, db_ok, problems)
        body: dict[str, Any] = {
            "status": "ok" if not problems else "degraded",
            "modelsLoaded": list(state["models_loaded"]),
            "db": db_ok,
            "corpus": corpus,
        }
        if problems:
            body["problems"] = problems
        if configs:
            body["configs"] = configs
        return body

    def config_states(r: Any, db_ok: bool, problems: list[str]) -> dict[str, Any]:
        """configs.<fts|dense|hybrid>: the evaluated config it serves (hash, params) and
        `state`: ready | off (fts-only deployment) | model_loading | model_failed |
        corpus_none | corpus_ambiguous | embedding (vectors/index being built) |
        no_vectors | no_index | shared_index. A live config that is not ready makes the
        service degraded (problem `<config>_<state>`, unless already listed)."""
        live = getattr(r, "live", None)
        out: dict[str, Any] = {k: dict(v) for k, v in live.describe().items()} if live else {}
        get_states = getattr(r, "config_states", None)
        if get_states is None or not db_ok:
            return out
        try:
            states = dict(get_states())
        except Exception:  # noqa: BLE001 (health reports, never raises)
            states = dict.fromkeys(LIVE_CONFIGS, "unknown")
        for name in NEEDS_MODEL:
            if state["model"] == "off":
                states[name] = "off"
            elif state["model"] != "ready":
                states[name] = f"model_{state['model']}"
        for name in LIVE_CONFIGS:
            st = states.get(name, "unknown")
            out.setdefault(name, {})["state"] = st
            # model_loading and corpus_* are already listed once at the top level; a
            # failed model is permanent, so it is also named per config it disables.
            already = st == "off" or st == "model_loading" or st.startswith("corpus_")
            if st != "ready" and not already:
                problems.append(f"{name}_{st}")
        return out

    @app.get("/health")
    async def health():
        body = await anyio.to_thread.run_sync(readiness)
        return JSONResponse(body, status_code=200 if body["status"] == "ok" else 503)

    @app.post("/retrieve")
    async def retrieve(req: RetrieveRequest):
        if req.config in OFFLINE_ONLY:
            return error(422, "config_offline_only", "This config is evaluated offline only.")
        if req.config not in LIVE_CONFIGS:
            return error(422, "config_unavailable", "This config is not available yet.")
        try:
            query = normalize_query(req.query)
        except QueryTooLongError:
            return error(422, "query_too_long", "Query is too long.")
        if req.config in NEEDS_MODEL and state["model"] == "off":  # fts-only deployment
            return error(422, "config_unavailable", "This config is not available yet.")
        if req.config in NEEDS_MODEL and state["model"] == "failed":
            # The loader never retries: only a restart (with the model files in place)
            # can fix it, so no Retry-After (same rule as no_vectors / no_index).
            return error(
                422, "config_unavailable", "This config cannot be served by this deployment."
            )
        if req.config in NEEDS_MODEL and state["model"] != "ready":
            return error(503, "not_ready", "Retrieval is starting, retry shortly.", RETRY_5)
        r: Retriever = state["retriever"]
        t0 = time.perf_counter()
        try:
            async with lane.slot():
                hits, gold, timings = await anyio.to_thread.run_sync(
                    r.search, query, req.k, req.questionId, req.config
                )
        except LaneBusyError:
            return error(503, "busy", "Retrieval is busy, retry shortly.", {"Retry-After": "1"})
        except CorpusUnavailableError as exc:
            if exc.permanent:  # no vectors / no index / shared index: retrying cannot help
                return error(
                    422, "config_unavailable", "This config cannot be served by this deployment."
                )
            return error(503, "not_ready", "Retrieval is starting, retry shortly.", RETRY_5)
        except ModelNotReadyError:
            return error(503, "not_ready", "Retrieval is starting, retry shortly.", RETRY_5)
        except DatabaseUnavailableError:
            return error(503, "db_unavailable", "Database unavailable.", {"Retry-After": "5"})
        except QueryTimeoutError:
            return error(503, "timeout", "Retrieval timed out.", {"Retry-After": "1"})
        total = round((time.perf_counter() - t0) * 1000, 2)
        results = []
        for h in hits:
            item = h.as_dict()
            if gold is not None:
                item["gold"] = {"isGold": h.chunk_id in gold, "sentIds": gold.get(h.chunk_id, [])}
            results.append(item)
        return {
            "config": req.config,
            "k": req.k,
            "results": results,
            "timingsMs": {**timings, "total": total},
            "license": {
                "spdx": HOTPOTQA_LICENSE.spdx,
                "attribution": HOTPOTQA_LICENSE.attribution,
            },
        }

    return app
