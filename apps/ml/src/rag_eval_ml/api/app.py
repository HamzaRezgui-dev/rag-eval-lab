"""ml-serve HTTP API (internal network only; never proxied by web).

M1: POST /retrieve with config "fts". Docs and OpenAPI routes are disabled (EXP-3).
Errors are fixed {code, message} bodies; request input is never echoed or logged
(EXP-8, PRIV-1).
"""

from __future__ import annotations

import json
import logging
import time
import uuid
from collections.abc import AsyncIterator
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
from rag_eval_ml.retrieval.fts import Hit
from rag_eval_ml.retrieval.pg import DatabaseUnavailableError, QueryTimeoutError
from rag_eval_ml.text import QueryTooLongError, normalize_query

log = logging.getLogger("rag_eval_ml.api")

LIVE_CONFIGS = ("fts",)  # dense and hybrid arrive in M2/M3
OFFLINE_ONLY = ("hybrid_rerank", "dense:granite")
HTTP_ERRORS = {
    404: ("not_found", "Not found."),
    405: ("method_not_allowed", "Method not allowed."),
}


class Retriever(Protocol):
    def search(
        self, query: str, k: int, question_id: str | None
    ) -> tuple[list[Hit], dict[int, list[int]] | None, dict[str, float]]: ...

    def ping(self) -> bool: ...


class RetrieveRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    query: str = Field(min_length=1, max_length=1000)
    config: Literal["fts", "dense", "hybrid", "hybrid_rerank", "dense:granite"]
    k: int = Field(default=10, ge=1, le=20)
    candidates: int | None = Field(default=None, ge=1, le=100)
    rerankTopN: int | None = Field(default=None, ge=1, le=50)  # noqa: N815 (API field name)
    questionId: str | None = Field(default=None, pattern=r"^[0-9a-f]{24}$")  # noqa: N815


def error(status: int, code: str, message: str, headers: dict[str, str] | None = None):
    return JSONResponse({"code": code, "message": message}, status_code=status, headers=headers)


def create_app(settings: Settings | None = None, retriever: Retriever | None = None) -> FastAPI:
    settings = settings or Settings.from_env()
    lane = Lane(settings.lane_concurrency, settings.lane_max_waiting, settings.lane_max_wait_s)
    state: dict[str, Any] = {"retriever": retriever}

    @asynccontextmanager
    async def lifespan(_: FastAPI) -> AsyncIterator[None]:
        pool = None
        if state["retriever"] is None:
            from rag_eval_ml.retrieval.pg import PgRetriever, open_pool

            pool = open_pool(settings)
            state["retriever"] = PgRetriever(pool, settings)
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

    @app.get("/health")
    async def health():
        r: Retriever | None = state["retriever"]
        db_ok = False
        if r is not None:
            try:
                db_ok = await anyio.to_thread.run_sync(r.ping)
            except Exception:  # noqa: BLE001 (health reports, never raises)
                db_ok = False
        body = {"status": "ok" if db_ok else "degraded", "modelsLoaded": [], "db": db_ok}
        return JSONResponse(body, status_code=200 if db_ok else 503)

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
        r: Retriever = state["retriever"]
        t0 = time.perf_counter()
        try:
            async with lane.slot():
                hits, gold, timings = await anyio.to_thread.run_sync(
                    r.search, query, req.k, req.questionId
                )
        except LaneBusyError:
            return error(503, "busy", "Retrieval is busy, retry shortly.", {"Retry-After": "1"})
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
