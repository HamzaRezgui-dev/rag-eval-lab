"""Hybrid retrieval: FTS and dense candidates of one corpus, fused by RRF (ADR-009).

The one implementation behind live `hybrid` (ml-serve) and the eval configs `hybrid`
and `hybrid_rerank` (ADR-001). Each retriever contributes its top `candidates`
(default 50, plan.md M3), with its own tie rule; RRF fuses them (k = 60 by default).
The dense side runs exactly like `dense` (exact scan or the HNSW index with the
index-only planner guard, retrieval/dense.py), so hnsw mode needs ef_search >= candidates.

Callers pass the query text already normalized and the query vector already computed:
live embeds the visitor's query; the eval reads the vector stored at embed time.
"""

from __future__ import annotations

import time
from dataclasses import dataclass, field

import numpy as np
from psycopg import Connection

from rag_eval_ml.retrieval.dense import dense_search
from rag_eval_ml.retrieval.fts import Hit, fts_search
from rag_eval_ml.retrieval.fusion import DEFAULT_CANDIDATES, DEFAULT_RRF_K, rrf


@dataclass(frozen=True)
class HybridParams:
    candidates: int = DEFAULT_CANDIDATES
    rrf_k: int = DEFAULT_RRF_K
    search_mode: str = "hnsw"  # dense side: "exact" or "hnsw"
    ef_search: int | None = 200
    max_lexemes: int = 32

    def __post_init__(self) -> None:
        if self.candidates < 1 or self.rrf_k < 1:
            raise ValueError("candidates and rrf_k must be >= 1")
        if self.search_mode == "hnsw" and (
            self.ef_search is None or self.ef_search < self.candidates
        ):
            raise ValueError("hnsw needs ef_search >= candidates")


@dataclass
class HybridResult:
    fused: list[tuple[int, float]]  # (chunk id, RRF score), best first, <= 2 x candidates
    fts_hits: list[Hit]  # with text, reused to avoid a second fetch
    dense_ids: list[int]
    timings_ms: dict[str, float] = field(default_factory=dict)


def hybrid_search(
    conn: Connection,
    query_text: str,
    query_vec: np.ndarray,
    embedder_id: str,
    corpus_id: int,
    params: HybridParams,
) -> HybridResult:
    t0 = time.perf_counter()
    fts_hits = fts_search(
        conn, query_text, params.candidates, params.max_lexemes, corpus_id=corpus_id
    )
    t1 = time.perf_counter()
    dense_hits = dense_search(
        conn,
        embedder_id,
        query_vec,
        params.candidates,
        corpus_id,
        mode=params.search_mode,
        ef_search=params.ef_search if params.search_mode == "hnsw" else None,
    )
    t2 = time.perf_counter()
    dense_ids = [h.chunk_id for h in dense_hits]
    fused = rrf([[h.chunk_id for h in fts_hits], dense_ids], k=params.rrf_k)
    t3 = time.perf_counter()
    return HybridResult(
        fused=fused,
        fts_hits=fts_hits,
        dense_ids=dense_ids,
        timings_ms={
            "fts": round((t1 - t0) * 1000, 2),
            "dense": round((t2 - t1) * 1000, 2),
            "fuse": round((t3 - t2) * 1000, 2),
        },
    )
