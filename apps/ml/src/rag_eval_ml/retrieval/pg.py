"""Postgres-backed retriever used by ml-serve: live `fts`, `dense` and `hybrid`.

Every request resolves the served corpus explicitly (retrieval/corpus.py) on its own
connection and scopes every query to it. The parameters of `dense` and `hybrid`
(ef_search, RRF k, candidates, lexeme cap) are read from the evaluated config files
(eval/configs/dense-bge-hnsw.json and hybrid.json), so the live path runs the
configuration whose metrics the Eval lab shows (ADR-001); /health reports their hashes.

Connections are autocommit, and each /retrieve runs in one REPEATABLE READ, READ ONLY
transaction: the corpus lookup, the searches, the text fetch and the gold lookup all see
one snapshot. Dense search's own block is then a savepoint that is rolled back after the
query (retrieval/dense.py), so its `SET LOCAL hnsw.ef_search` and planner guard apply to
the vector query only.
"""

from __future__ import annotations

import time
from dataclasses import dataclass
from typing import Any

from psycopg import OperationalError
from psycopg.errors import QueryCanceled
from psycopg_pool import ConnectionPool, PoolTimeout

from rag_eval_ml.config import Settings
from rag_eval_ml.embedders.base import Embedder
from rag_eval_ml.eval.config import RetrievalConfig, load_config
from rag_eval_ml.retrieval.corpus import (
    CorpusUnavailableError,
    ServedCorpus,
    check_dense_ready,
    resolve_corpus,
)
from rag_eval_ml.retrieval.dense import dense_search
from rag_eval_ml.retrieval.fts import Hit, fts_search, gold_for_question, hits_for_ids
from rag_eval_ml.retrieval.hybrid import HybridParams, hybrid_search


class DatabaseUnavailableError(Exception):
    pass


class QueryTimeoutError(Exception):
    pass


class ModelNotReadyError(Exception):
    """dense/hybrid requested before the query embedder is loaded (or after it failed)."""


LIVE_CONFIG_FILES = {"fts": "fts", "dense": "dense-bge-hnsw", "hybrid": "hybrid"}


@dataclass(frozen=True)
class LiveConfigs:
    fts: RetrievalConfig
    dense: RetrievalConfig
    hybrid: RetrievalConfig

    @classmethod
    def load(cls) -> LiveConfigs:
        loaded = {k: load_config(v) for k, v in LIVE_CONFIG_FILES.items()}
        live = cls(**loaded)
        live.validate()
        return live

    def validate(self) -> None:
        if self.fts.retriever != "fts" or self.dense.retriever != "dense":
            raise ValueError("live fts/dense config files have the wrong retriever")
        if self.hybrid.retriever != "hybrid" or self.hybrid.rerank is not None:
            raise ValueError("the live hybrid config must be hybrid without a reranker")
        if self.dense.embedder != self.hybrid.embedder:
            raise ValueError("live dense and hybrid must use the same embedder")

    def describe(self) -> dict[str, Any]:
        return {
            name: {
                "configName": c.name,
                "configHash": c.config_hash,
                "searchMode": c.search_mode,
                **({"efSearch": c.ef_search} if c.ef_search else {}),
                **({"rrfK": c.rrf_k, "candidates": c.candidates} if c.rrf_k else {}),
            }
            for name, c in (("fts", self.fts), ("dense", self.dense), ("hybrid", self.hybrid))
        }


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
        kwargs={"application_name": application_name, "connect_timeout": 2, "autocommit": True},
        # Validate each connection when it is checked out (a cheap round trip). Without it,
        # a connection the server dropped (db restart or recreate, OOM kill, terminate)
        # stayed in the pool and the next /health or search failed with 503 (lessons.md,
        # first CI run). The check discards it and hands out a fresh one instead.
        check=ConnectionPool.check_connection,
        configure=_register_vector,
        open=True,
    )


# First statement of each /retrieve transaction (bind-free, static).
SNAPSHOT_SQL = "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY"


def _register_vector(conn) -> None:
    from pgvector.psycopg import register_vector

    register_vector(conn)


def _ms(t0: float) -> float:
    return round((time.perf_counter() - t0) * 1000, 2)


class PgRetriever:
    def __init__(
        self,
        pool: ConnectionPool,
        settings: Settings,
        embedder: Embedder | None = None,
        live: LiveConfigs | None = None,
    ):
        self._pool = pool
        self._settings = settings
        self._embedder = embedder
        self._live = live or LiveConfigs.load()

    @property
    def live(self) -> LiveConfigs:
        return self._live

    def set_embedder(self, embedder: Embedder) -> None:
        from rag_eval_ml.embedders.registry import get_spec

        if embedder.spec.id != get_spec(self._live.dense.embedder or "").id:
            raise ValueError(f"{embedder.spec.id} is not the live dense embedder")
        self._embedder = embedder

    def ping(self) -> bool:
        try:
            with self._pool.connection(timeout=0.5) as conn:
                conn.execute("SELECT 1")
            return True
        except Exception:  # noqa: BLE001
            return False

    def served_corpus(self) -> ServedCorpus:
        """The corpus requests are served from; raises CorpusUnavailableError."""
        try:
            with self._pool.connection(timeout=0.5) as conn:
                return resolve_corpus(conn, self._settings.serve_subset)
        except (PoolTimeout, OperationalError) as exc:
            raise DatabaseUnavailableError from exc

    def config_states(self) -> dict[str, str]:
        """Per live config: "ready", or why it cannot be served now (a
        CorpusUnavailableError reason, "model_loading"/"model_failed" are added by the
        app). One corpus lookup, one dense-state query; for /health."""
        from rag_eval_ml.embedders.registry import get_spec

        try:
            with self._pool.connection(timeout=0.5) as conn:
                try:
                    corpus = resolve_corpus(conn, self._settings.serve_subset)
                except CorpusUnavailableError as exc:
                    return dict.fromkeys(LIVE_CONFIG_FILES, f"corpus_{exc.reason}")
                states = {"fts": "ready"}
                for name, cfg in (("dense", self._live.dense), ("hybrid", self._live.hybrid)):
                    try:
                        check_dense_ready(
                            conn,
                            corpus,
                            get_spec(cfg.embedder or "").id,
                            needs_index=cfg.search_mode == "hnsw",
                        )
                        states[name] = "ready"
                    except CorpusUnavailableError as exc:
                        states[name] = exc.reason
                return states
        except (PoolTimeout, OperationalError) as exc:
            raise DatabaseUnavailableError from exc

    def search(
        self,
        query: str,
        k: int,
        question_id: str | None,
        config: str = "fts",
    ) -> tuple[list[Hit], dict[int, list[int]] | None, dict[str, float]]:
        if config not in LIVE_CONFIG_FILES:
            raise ValueError(f"{config!r} is not a live config")
        embedder = self._embedder
        if config != "fts" and embedder is None:
            raise ModelNotReadyError
        try:
            with self._pool.connection() as conn, conn.transaction():
                # One snapshot for the whole request: a corpus replaced between the
                # lookup and the search cannot turn into an empty 200 (M3 review).
                conn.execute(SNAPSHOT_SQL)
                corpus = resolve_corpus(conn, self._settings.serve_subset)
                timings: dict[str, float] = {}
                if config == "fts":
                    t0 = time.perf_counter()
                    hits = fts_search(
                        conn, query, k, self._live.fts.max_lexemes, corpus_id=corpus.id
                    )
                    timings["fts"] = _ms(t0)
                else:
                    cfg = self._live.dense if config == "dense" else self._live.hybrid
                    check_dense_ready(
                        conn, corpus, embedder.spec.id, needs_index=cfg.search_mode == "hnsw"
                    )
                    hits = self._dense_or_hybrid(conn, embedder, corpus, query, k, config, timings)
                gold = gold_for_question(conn, question_id, corpus.id) if question_id else None
        except QueryCanceled as exc:  # statement_timeout of the role (2 s)
            raise QueryTimeoutError from exc
        except (PoolTimeout, OperationalError) as exc:
            raise DatabaseUnavailableError from exc
        return hits, gold, timings

    def _dense_or_hybrid(
        self,
        conn,
        embedder: Embedder,
        corpus: ServedCorpus,
        query: str,
        k: int,
        config: str,
        timings: dict[str, float],
    ) -> list[Hit]:
        """Timings: embed; dense (search + text fetch); hybrid: fts, dense, fuse (RRF +
        text fetch of the top k)."""
        if not query:  # nothing to embed or match (normalized to empty): same as fts
            return []
        t0 = time.perf_counter()
        vec = embedder.embed_queries([query])[0]
        timings["embed"] = _ms(t0)
        if config == "dense":
            cfg = self._live.dense
            t0 = time.perf_counter()
            found = dense_search(
                conn,
                embedder.spec.id,
                vec,
                k,
                corpus.id,
                mode=cfg.search_mode,
                ef_search=cfg.ef_search,
            )
            hits = hits_for_ids(conn, [(h.chunk_id, h.score) for h in found], corpus.id)
            timings["dense"] = _ms(t0)
            return hits
        cfg = self._live.hybrid
        params = HybridParams(
            candidates=cfg.candidates or 50,
            rrf_k=cfg.rrf_k or 60,
            search_mode=cfg.search_mode,
            ef_search=cfg.ef_search,
            max_lexemes=cfg.max_lexemes,
        )
        result = hybrid_search(conn, query, vec, embedder.spec.id, corpus.id, params)
        t0 = time.perf_counter()
        hits = hits_for_ids(conn, result.fused[:k], corpus.id)
        timings.update(result.timings_ms)
        timings["fuse"] = round(timings["fuse"] + _ms(t0), 2)
        return hits


__all__ = [
    "CorpusUnavailableError",
    "DatabaseUnavailableError",
    "LiveConfigs",
    "ModelNotReadyError",
    "PgRetriever",
    "QueryTimeoutError",
    "open_pool",
]
