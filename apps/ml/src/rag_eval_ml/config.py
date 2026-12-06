"""Settings from environment variables only.

Database connection parameters use the standard libpq variables (PGHOST, PGPORT,
PGDATABASE, PGUSER, PGPASSWORD), so passwords never need URL encoding and never
appear in a connection string that could be logged.
"""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path


def _int(name: str, default: int) -> int:
    return int(os.environ.get(name, default))


def _float(name: str, default: float) -> float:
    return float(os.environ.get(name, default))


def _subset(name: str) -> str | None:
    """SERVE_SUBSET: one of the known subsets, or unset/empty (then exactly one ready
    corpus must exist; retrieval/corpus.py)."""
    from rag_eval_ml.subsets import SUBSET_SIZES

    value = os.environ.get(name, "").strip()
    if not value:
        return None
    if value not in SUBSET_SIZES:
        raise ValueError(f"{name} must be one of {sorted(SUBSET_SIZES)}, got {value!r}")
    return value


@dataclass(frozen=True)
class Settings:
    fixtures_dir: Path
    db_pool_max: int
    db_pool_max_lifetime_s: float
    db_pool_timeout_s: float
    lane_concurrency: int
    lane_max_waiting: int
    lane_max_wait_s: float
    max_k: int
    max_candidates: int
    max_lexemes: int
    # M3: explicit served corpus and live dense/hybrid. ef_search, RRF k and the
    # candidate depth are not settings: they come from the evaluated config files
    # (eval/configs/dense-bge-hnsw.json, hybrid.json), so served = evaluated (ADR-001).
    serve_subset: str | None
    models_dir: Path
    load_model: bool  # False: fts only, no embedder (tests and tools)
    embed_threads: int

    @classmethod
    def from_env(cls) -> Settings:
        return cls(
            fixtures_dir=Path(os.environ.get("FIXTURES_DIR", "/app/data/fixtures")),
            db_pool_max=_int("DB_POOL_MAX", 3),
            db_pool_max_lifetime_s=_float("DB_POOL_MAX_LIFETIME_S", 60.0),
            db_pool_timeout_s=_float("DB_POOL_TIMEOUT_S", 1.0),
            lane_concurrency=_int("LANE_CONCURRENCY", 1),
            lane_max_waiting=_int("LANE_MAX_WAITING", 8),
            lane_max_wait_s=_float("LANE_MAX_WAIT_S", 2.0),
            max_k=20,
            max_candidates=100,
            max_lexemes=_int("FTS_MAX_LEXEMES", 32),
            serve_subset=_subset("SERVE_SUBSET"),
            models_dir=Path(os.environ.get("MODELS_DIR", "/cache")),
            load_model=os.environ.get("ML_LOAD_MODEL", "1") != "0",
            # One thread on core 0 (system-design 3.2); the same variable compose sets.
            embed_threads=_int("ORT_INTRA_OP_NUM_THREADS", 1),
        )
