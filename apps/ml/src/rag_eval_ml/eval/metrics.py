"""Retrieval metrics, own implementation (plan.md section 9, ADR-010).

Binary relevance: a chunk is relevant iff it is a gold supporting paragraph (HotpotQA
has two per question). The ranking is decided once, upstream (SQL: score descending,
chunk id ascending), and both this module and ranx consume that order; nothing here
re-sorts by score.

Per question, with G the gold set and r_1..r_D the ranking (depth D):
- recall@k   = |G ∩ top k| / |G|
- hit@k      = 1 if |G ∩ top k| >= 1
- both_hit@k = 1 if G ⊆ top k  (all gold in the top k: the multi-hop requirement; own only).
               Reported for k >= 2 only: with two gold paragraphs both_hit@1 is 0 by
               construction and only adds a column of zeros.
- mrr        = 1 / rank of the first gold chunk within depth D, else 0 (MRR@D)
- ndcg@k     = DCG@k / IDCG@k, DCG = sum over gold at rank i <= k of 1 / log2(i + 1),
               IDCG = sum_{i=1}^{min(|G|, k)} 1 / log2(i + 1)
A question with no gold scores 0 everywhere (does not happen in HotpotQA; tested).
Aggregates are plain means over questions, overall and per question type.
"""

from __future__ import annotations

import math
from collections.abc import Iterable, Sequence
from dataclasses import dataclass

DEFAULT_KS: tuple[int, ...] = (1, 2, 5, 10, 20)
BOTH_HIT_MIN_K = 2
NDCG_K = 10


@dataclass(frozen=True)
class Judged:
    qid: str
    qtype: str
    gold: frozenset[int]
    ranking: tuple[int, ...]


def gold_rank_map(ranking: Sequence[int], gold: Iterable[int]) -> dict[int, int | None]:
    """1-based rank of each gold id within the ranking, None if absent."""
    pos = {doc: i + 1 for i, doc in enumerate(ranking)}
    return {g: pos.get(g) for g in sorted(gold)}


def _check(ranking: Sequence[int]) -> None:
    if len(set(ranking)) != len(ranking):
        raise ValueError("ranking contains duplicate ids")


def metric_names(ks: Sequence[int] = DEFAULT_KS, ndcg_k: int = NDCG_K) -> list[str]:
    names = []
    for k in ks:
        names += [f"recall@{k}", f"hit@{k}"]
        if k >= BOTH_HIT_MIN_K:
            names.append(f"both_hit@{k}")
    return [*names, "mrr", f"ndcg@{ndcg_k}"]


def question_metrics(
    ranking: Sequence[int],
    gold: Iterable[int],
    ks: Sequence[int] = DEFAULT_KS,
    ndcg_k: int = NDCG_K,
) -> dict[str, float]:
    _check(ranking)
    gold_set = set(gold)
    ranks = sorted(r for r in gold_rank_map(ranking, gold_set).values() if r is not None)
    n_gold = len(gold_set)
    out: dict[str, float] = {}
    for k in ks:
        found = sum(1 for r in ranks if r <= k)
        out[f"recall@{k}"] = found / n_gold if n_gold else 0.0
        out[f"hit@{k}"] = 1.0 if found >= 1 else 0.0
        if k >= BOTH_HIT_MIN_K:
            out[f"both_hit@{k}"] = 1.0 if n_gold and found == n_gold else 0.0
    out["mrr"] = 1.0 / ranks[0] if ranks else 0.0
    dcg = sum(1.0 / math.log2(r + 1) for r in ranks if r <= ndcg_k)
    idcg = sum(1.0 / math.log2(i + 1) for i in range(1, min(n_gold, ndcg_k) + 1))
    out[f"ndcg@{ndcg_k}"] = dcg / idcg if idcg else 0.0
    return out


def aggregate(rows: Iterable[tuple[str, dict[str, float]]]) -> dict[str, dict[str, float]]:
    """Means per group: 'overall' plus one group per question type. Adds 'n'."""
    groups: dict[str, list[dict[str, float]]] = {"overall": []}
    for qtype, m in rows:
        groups["overall"].append(m)
        groups.setdefault(qtype, []).append(m)
    out: dict[str, dict[str, float]] = {}
    for name, ms in groups.items():
        if not ms:
            out[name] = {"n": 0}
            continue
        keys = ms[0].keys()
        agg = {key: math.fsum(m[key] for m in ms) / len(ms) for key in keys}
        agg["n"] = len(ms)
        out[name] = agg
    return out
