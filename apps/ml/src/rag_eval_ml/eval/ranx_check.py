"""Cross-check of the own metrics against ranx (MIT), ml-cli only (ADR-010).

ranx gets the ranking through rank-derived scores (depth - position), strictly
decreasing, so its internal sort cannot reorder ties differently from the SQL tie rule
(score desc, chunk id asc). both_hit@k has no ranx counterpart and is checked by
hand-computed unit tests instead.
"""

from __future__ import annotations

from collections.abc import Sequence

from rag_eval_ml.eval.metrics import NDCG_K, Judged, question_metrics

TOLERANCE = 1e-9


def ranx_available() -> bool:
    try:
        import ranx  # noqa: F401
    except ImportError:
        return False
    return True


def metric_map(ks: Sequence[int], depth: int, ndcg_k: int = NDCG_K) -> dict[str, str]:
    """own metric name -> ranx metric name."""
    m = {}
    for k in ks:
        m[f"recall@{k}"] = f"recall@{k}"
        m[f"hit@{k}"] = f"hit_rate@{k}"
    m["mrr"] = f"mrr@{depth}"
    m[f"ndcg@{ndcg_k}"] = f"ndcg@{ndcg_k}"
    return m


def ranx_per_question(
    items: Sequence[Judged], ks: Sequence[int], depth: int, ndcg_k: int = NDCG_K
) -> dict[str, dict[str, float]]:
    """{qid: {own metric name: ranx value}} for questions with a non-empty ranking and gold.

    Questions without gold or without results are left out: ranx needs at least one
    relevant and one retrieved document per query; the own module scores them 0
    (tested separately).
    """
    from ranx import Qrels, Run, evaluate

    usable = [it for it in items if it.gold and it.ranking]
    if not usable:
        return {}
    qrels = Qrels({it.qid: {f"d{g}": 1 for g in it.gold} for it in usable})
    run = Run(
        {
            it.qid: {f"d{d}": float(depth - i) for i, d in enumerate(it.ranking[:depth])}
            for it in usable
        }
    )
    names = metric_map(ks, depth, ndcg_k)
    evaluate(qrels, run, list(names.values()), save_results_in_run=True, make_comparable=False)
    return {
        it.qid: {own: float(run.scores[rx][it.qid]) for own, rx in names.items()} for it in usable
    }


def cross_check(
    items: Sequence[Judged], ks: Sequence[int], depth: int, ndcg_k: int = NDCG_K
) -> dict[str, float | int]:
    """Max absolute difference between own and ranx values over all questions/metrics."""
    theirs = ranx_per_question(items, ks, depth, ndcg_k)
    max_diff = 0.0
    n = 0
    for it in items:
        if it.qid not in theirs:
            continue
        mine = question_metrics(it.ranking[:depth], it.gold, ks, ndcg_k)
        for name, value in theirs[it.qid].items():
            max_diff = max(max_diff, abs(mine[name] - value))
            n += 1
    return {"max_abs_diff": max_diff, "n_values": n, "n_questions": len(theirs)}
