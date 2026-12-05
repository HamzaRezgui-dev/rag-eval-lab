"""Own retrieval metrics: hand-computed cases, edge cases and property-style checks."""

import itertools
import math
import random

import pytest

from rag_eval_ml.eval.metrics import aggregate, gold_rank_map, metric_names, question_metrics

L2 = math.log2


def test_hand_computed_both_gold_found():
    # gold 7 at rank 2, gold 9 at rank 4
    m = question_metrics([3, 7, 5, 9, 1], {7, 9}, ks=(1, 2, 5))
    assert m["recall@1"] == 0.0
    assert m["recall@2"] == 0.5
    assert m["recall@5"] == 1.0
    assert (m["hit@1"], m["hit@2"], m["hit@5"]) == (0.0, 1.0, 1.0)
    assert (m["both_hit@1"], m["both_hit@2"], m["both_hit@5"]) == (0.0, 0.0, 1.0)
    assert m["mrr"] == 0.5
    dcg = 1 / L2(3) + 1 / L2(5)
    idcg = 1 / L2(2) + 1 / L2(3)
    assert m["ndcg@10"] == pytest.approx(dcg / idcg, abs=1e-12)


def test_hand_computed_one_gold_missing():
    m = question_metrics([4, 2, 8], {2, 99}, ks=(1, 2, 3))
    assert m["recall@3"] == 0.5
    assert m["hit@3"] == 1.0
    assert m["both_hit@3"] == 0.0  # 99 never retrieved
    assert m["mrr"] == 0.5
    assert m["ndcg@10"] == pytest.approx((1 / L2(3)) / (1 / L2(2) + 1 / L2(3)), abs=1e-12)


def test_perfect_ranking_scores_one():
    m = question_metrics([1, 2, 3], {1, 2}, ks=(2,))
    assert m == {"recall@2": 1.0, "hit@2": 1.0, "both_hit@2": 1.0, "mrr": 1.0, "ndcg@10": 1.0}


def test_no_gold_retrieved_scores_zero():
    m = question_metrics([5, 6, 7], {1, 2}, ks=(1, 3))
    assert all(v == 0.0 for v in m.values())


def test_empty_ranking_scores_zero():
    m = question_metrics([], {1, 2}, ks=(1, 5))
    assert all(v == 0.0 for v in m.values())


def test_question_without_gold_scores_zero_not_nan():
    m = question_metrics([1, 2, 3], set(), ks=(1, 2))
    assert all(v == 0.0 for v in m.values())


def test_gold_beyond_ndcg_cutoff_counts_for_recall_and_mrr_only():
    ranking = list(range(100, 115))  # 15 non-gold ids
    ranking[11] = 1  # gold at rank 12
    m = question_metrics(ranking, {1, 2}, ks=(10, 20))
    assert m["ndcg@10"] == 0.0
    assert m["recall@10"] == 0.0
    assert m["recall@20"] == 0.5
    assert m["mrr"] == pytest.approx(1 / 12)


def test_ties_are_not_reordered():
    """The ranking order is decided upstream (score desc, chunk id asc). The module never
    re-sorts, so two orders of the same ids give the metrics of their own order."""
    a = question_metrics([10, 20, 30], {20, 30}, ks=(1, 2))
    b = question_metrics([20, 10, 30], {20, 30}, ks=(1, 2))
    assert a["mrr"] == 0.5 and b["mrr"] == 1.0
    assert a["hit@1"] == 0.0 and b["hit@1"] == 1.0


def test_duplicate_ids_in_a_ranking_are_rejected():
    with pytest.raises(ValueError, match="duplicate"):
        question_metrics([1, 2, 1], {1})


def test_gold_rank_map_reports_missing_as_none():
    assert gold_rank_map([5, 9, 7], {7, 3}) == {3: None, 7: 3}


def test_metric_names_order():
    assert metric_names((1, 5)) == [
        "recall@1",
        "hit@1",
        "both_hit@1",
        "recall@5",
        "hit@5",
        "both_hit@5",
        "mrr",
        "ndcg@10",
    ]


def test_aggregate_means_by_type():
    rows = [
        ("bridge", {"recall@1": 1.0, "mrr": 1.0}),
        ("bridge", {"recall@1": 0.0, "mrr": 0.5}),
        ("comparison", {"recall@1": 0.5, "mrr": 0.25}),
    ]
    agg = aggregate(rows)
    assert agg["bridge"] == {"recall@1": 0.5, "mrr": 0.75, "n": 2}
    assert agg["comparison"] == {"recall@1": 0.5, "mrr": 0.25, "n": 1}
    assert agg["overall"]["n"] == 3
    assert agg["overall"]["recall@1"] == pytest.approx(0.5)
    assert agg["overall"]["mrr"] == pytest.approx(1.75 / 3)


def test_aggregate_of_nothing_has_overall_with_zero_n():
    assert aggregate([]) == {"overall": {"n": 0}}


def _random_case(rng: random.Random):
    pool = list(range(1, 60))
    ranking = rng.sample(pool, rng.randint(0, 40))
    gold = set(rng.sample(pool, rng.randint(1, 3)))
    return ranking, gold


@pytest.mark.parametrize("seed", range(200))
def test_properties_hold_on_random_rankings(seed):
    rng = random.Random(seed)
    ranking, gold = _random_case(rng)
    ks = (1, 2, 5, 10, 20)
    m = question_metrics(ranking, gold, ks)
    for small, big in itertools.pairwise(ks):
        # monotonic in k
        assert m[f"recall@{small}"] <= m[f"recall@{big}"]
        assert m[f"hit@{small}"] <= m[f"hit@{big}"]
        assert m[f"both_hit@{small}"] <= m[f"both_hit@{big}"]
    for k in ks:
        assert m[f"both_hit@{k}"] <= m[f"recall@{k}"] <= m[f"hit@{k}"]
        assert m[f"both_hit@{k}"] == (1.0 if m[f"recall@{k}"] == 1.0 else 0.0)
    assert 0.0 <= m["ndcg@10"] <= 1.0 + 1e-12
    assert 0.0 <= m["mrr"] <= 1.0
    # MRR > 0 iff some gold is retrieved at all
    assert (m["mrr"] > 0) == bool(gold & set(ranking))
    # Moving a gold id up by one position never lowers any metric.
    ranks = [i for i, d in enumerate(ranking) if d in gold]
    if ranks and ranks[-1] > 0 and ranking[ranks[-1] - 1] not in gold:
        i = ranks[-1]
        better = [*ranking[: i - 1], ranking[i], ranking[i - 1], *ranking[i + 1 :]]
        mb = question_metrics(better, gold, ks)
        assert all(mb[name] >= m[name] - 1e-12 for name in m)
