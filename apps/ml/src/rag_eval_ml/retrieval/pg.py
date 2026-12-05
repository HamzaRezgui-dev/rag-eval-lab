"""Postgres-backed retriever used by ml-serve."""

from __future__ import annotations

import time

from psycopg import OperationalError
from psycopg.errors import QueryCanceled
from psycopg_pool import ConnectionPool, PoolTimeout

from rag_eval_ml.config import Settings
from rag_eval_ml.retrieval.fts import Hit, fts_search, gold_for_question


class DatabaseUnavailableError(Exception):
    pass


class QueryTimeoutError(Exception):
    pass


def open_pool(
    settings: Settings, conninfo: str = "", application_name: str = "ml-serve"
) -> ConnectionPool:
    # Empty conninfo: libpq reads PGHOST, PGUSER, PGPASSWORD, PGDATABASE from the env.
    return ConnectionPool(
        conninfo=conninfo,
        min_size=1,
        max_size=settings.db_pool_max,
        max_lifetime=settings.db_pool_max_lifetime_s,
        timeout=settings.db_pool_timeout_s,
        kwargs={"application_name": application_name, "connect_timeout": 2},
        # Validate each connection when it is checked out (a cheap round trip). Without it,
        # a connection the server dropped (db restart or recreate, OOM kill, terminate)
        # stayed in the pool and the next /health or search failed with 503 (lessons.md,
        # first CI run). The check discards it and hands out a fresh one instead.
        check=ConnectionPool.check_connection,
        open=True,
    )


class PgRetriever:
    def __init__(self, pool: ConnectionPool, settings: Settings):
        self._pool = pool
        self._settings = settings

    def ping(self) -> bool:
        try:
            with self._pool.connection(timeout=0.5) as conn:
                conn.execute("SELECT 1")
            return True
        except Exception:  # noqa: BLE001
            return False

    def search(
        self, query: str, k: int, question_id: str | None
    ) -> tuple[list[Hit], dict[int, list[int]] | None, dict[str, float]]:
        try:
            with self._pool.connection() as conn:
                t0 = time.perf_counter()
                hits = fts_search(conn, query, k, self._settings.max_lexemes)
                fts_ms = round((time.perf_counter() - t0) * 1000, 2)
                gold = gold_for_question(conn, question_id) if question_id else None
        except QueryCanceled as exc:  # statement_timeout of the role (2 s)
            raise QueryTimeoutError from exc
        except (PoolTimeout, OperationalError) as exc:
            raise DatabaseUnavailableError from exc
        return hits, gold, {"fts": fts_ms}
