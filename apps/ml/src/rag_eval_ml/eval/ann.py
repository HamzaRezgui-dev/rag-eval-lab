"""ANN-vs-exact check (plan.md section 9, ADR-005): how much of the exact top-k the HNSW
index returns, per ef_search, using the stored question vectors of one subset.

overlap@k = |exact top-k ∩ hnsw top-k| / k, averaged over questions. Exact search is the
reference (same SQL module, mode='exact'). Latency is per query on the host that ran
it, through the same SQL as the eval.
"""

from __future__ import annotations

import statistics
import time
from collections.abc import Sequence
from typing import Any

from psycopg import Connection

from rag_eval_ml.adapters.hotpotqa import ADAPTER_NAME
from rag_eval_ml.embedders.base import as_array
from rag_eval_ml.embedders.registry import EmbedderSpec
from rag_eval_ml.eval.runner import (
    CORPUS_SQL,
    EMBEDDING_SET_SQL,
    QUESTION_VECTORS_SQL,
    SETS_PER_EMBEDDER_SQL,
    EvalSetupError,
)
from rag_eval_ml.retrieval.dense import dense_search


def overlap(exact: Sequence[int], approx: Sequence[int], k: int) -> float:
    return len(set(exact[:k]) & set(approx[:k])) / k


def ann_check(
    conn: Connection,
    spec: EmbedderSpec,
    subset: str,
    efs: Sequence[int],
    ks: Sequence[int] = (10, 20),
) -> dict[str, Any]:
    corpus = conn.execute(CORPUS_SQL, {"name": ADAPTER_NAME, "subset": subset}).fetchone()
    if corpus is None:
        raise EvalSetupError(f"subset {subset!r} is not ingested")
    corpus_id = corpus[0]
    key = {"corpus_id": corpus_id, "embedder_id": spec.id}
    es = conn.execute(EMBEDDING_SET_SQL, key).fetchone()
    if es is None or es[1] != "ready":
        raise EvalSetupError(f"no ready embedding set for {spec.id}")
    if conn.execute(SETS_PER_EMBEDDER_SQL, key).fetchone()[0] != 1:
        raise EvalSetupError("ANN check needs one corpus per embedder in the database")
    vecs = [(int(q), as_array(v)) for q, v in conn.execute(QUESTION_VECTORS_SQL, key)]
    vecs.sort(key=lambda x: x[0])
    kmax = max(ks)
    exact: dict[int, list[int]] = {}
    exact_ms = []
    for qid, v in vecs:
        t0 = time.perf_counter()
        exact[qid] = [h.chunk_id for h in dense_search(conn, spec.id, v, kmax, corpus_id)]
        exact_ms.append((time.perf_counter() - t0) * 1000)
    rows = []
    for ef in efs:
        k_eff = min(kmax, ef)
        ov: dict[int, list[float]] = {k: [] for k in ks if k <= ef}
        ms = []
        for qid, v in vecs:
            t0 = time.perf_counter()
            approx = [
                h.chunk_id
                for h in dense_search(conn, spec.id, v, k_eff, corpus_id, mode="hnsw", ef_search=ef)
            ]
            ms.append((time.perf_counter() - t0) * 1000)
            for k in ov:
                ov[k].append(overlap(exact[qid], approx, k))
        rows.append(
            {
                "ef_search": ef,
                **{f"overlap@{k}": round(statistics.fmean(v), 5) for k, v in ov.items()},
                **{f"questions_below_1@{k}": sum(1 for x in v if x < 1.0) for k, v in ov.items()},
                "p50_ms": round(statistics.median(ms), 3),
                "mean_ms": round(statistics.fmean(ms), 3),
            }
        )
    return {
        "embedder": spec.id,
        "subset": subset,
        "n_questions": len(vecs),
        "n_vectors": es[5],
        "index_params": es[4],
        "exact_p50_ms": round(statistics.median(exact_ms), 3),
        "exact_mean_ms": round(statistics.fmean(exact_ms), 3),
        "rows": rows,
    }
