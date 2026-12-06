"""Reciprocal rank fusion (ADR-009) and the rerank reorder, as pure functions.

Used by ml-serve (`hybrid`) and by the eval (`hybrid`, `hybrid_rerank`) through
retrieval/hybrid.py: one implementation (ADR-001).

RRF: score(d) = sum over the input rankings that contain d of 1 / (k + rank_i(d)), with
1-based ranks. A document missing from a list contributes nothing for that list.

Tie rule (deterministic): score descending, then chunk id ascending, the same rule as
every other ranking in this project (plan.md section 9). Sums use math.fsum, which is
correctly rounded, so the score of a document does not depend on the order in which
its contributions are added: two documents with ranks (a, b) and (b, a) tie exactly and
the chunk id decides.
"""

from __future__ import annotations

import math
from collections.abc import Sequence

DEFAULT_RRF_K = 60
DEFAULT_CANDIDATES = 50


def rrf(
    rankings: Sequence[Sequence[int]], k: int = DEFAULT_RRF_K, limit: int | None = None
) -> list[tuple[int, float]]:
    """Fuse rankings of chunk ids into one list of (chunk id, RRF score)."""
    if k < 1:
        raise ValueError("rrf k must be >= 1")
    contributions: dict[int, list[float]] = {}
    for ranking in rankings:
        if len(set(ranking)) != len(ranking):
            raise ValueError("a ranking contains duplicate ids")
        for rank, doc in enumerate(ranking, start=1):
            contributions.setdefault(doc, []).append(1.0 / (k + rank))
    fused = [(doc, math.fsum(parts)) for doc, parts in contributions.items()]
    fused.sort(key=lambda x: (-x[1], x[0]))
    return fused if limit is None else fused[:limit]


def rerank_order(
    ranked: Sequence[tuple[int, float]], scores: Sequence[float], top_n: int
) -> list[tuple[int, float]]:
    """Reorder the first top_n entries of `ranked` by reranker score; keep the rest.

    `scores[i]` belongs to `ranked[i]` (len(scores) == min(top_n, len(ranked))). Ties in
    the reranker score keep the incoming order (the better hybrid rank first). The
    returned score is the reranker score for the reranked head and the incoming
    (RRF) score for the tail: two scales, so only the order is meaningful.
    """
    n = min(top_n, len(ranked))
    if len(scores) != n:
        raise ValueError(f"expected {n} reranker scores, got {len(scores)}")
    head = sorted(range(n), key=lambda i: (-scores[i], i))
    return [(ranked[i][0], float(scores[i])) for i in head] + list(ranked[n:])
