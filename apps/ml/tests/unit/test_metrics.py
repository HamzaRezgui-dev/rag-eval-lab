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
    assert "both_hit@1" not in m  # 0 by construction with two gold: not reported
    assert (m["both_hit@2"], m["both_hit@5"]) == (0.0, 1.0)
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
        if small >= 2:
            assert m[f"both_hit@{small}"] <= m[f"both_hit@{big}"]
    for k in ks[1:]:  # both_hit is reported from k = 2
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


# --- edge cases (M2 test hardening) ----------------------------------------------------


def test_k_larger_than_the_ranking_uses_what_was_retrieved():
    # 2 results, gold {1, 2}: only 1 found, at rank 2. Every k >= 2 sees the same list.
    m = question_metrics([5, 1], {1, 2}, ks=(1, 2, 5, 10, 20))
    assert [m[f"recall@{k}"] for k in (1, 2, 5, 10, 20)] == [0.0, 0.5, 0.5, 0.5, 0.5]
    assert [m[f"hit@{k}"] for k in (1, 2, 5, 10, 20)] == [0.0, 1.0, 1.0, 1.0, 1.0]
    assert all(m[f"both_hit@{k}"] == 0.0 for k in (2, 5, 10, 20))
    # IDCG still assumes both gold could have been placed: a short list is not a free pass.
    assert m["ndcg@10"] == pytest.approx((1 / L2(3)) / (1 + 1 / L2(3)), abs=1e-12)
    full = question_metrics([2, 1], {1, 2}, ks=(20,))
    assert full["recall@20"] == full["both_hit@20"] == full["ndcg@10"] == 1.0


@pytest.mark.parametrize("ranking", [[3, 1, 9, 1], [1, 1], [2, 2, 1]])
def test_duplicates_are_rejected_even_when_they_are_gold(ranking):
    """A duplicate gold id would otherwise be ranked at its LAST position (the position
    map keeps the last occurrence), silently changing MRR and nDCG."""
    with pytest.raises(ValueError, match="duplicate"):
        question_metrics(ranking, {1, 2})


@pytest.mark.parametrize(("rank", "ndcg"), [(1, 1.0), (2, 1 / L2(3)), (3, 0.5), (11, 0.0)])
def test_single_gold_question(rank, ndcg):
    """|G| = 1: IDCG is 1, both_hit equals hit, recall equals hit."""
    ranking = [100 + i for i in range(12)]
    ranking[rank - 1] = 7
    m = question_metrics(ranking, {7}, ks=(1, 2, 5, 10))
    assert m["ndcg@10"] == pytest.approx(ndcg, abs=1e-12)
    assert m["mrr"] == pytest.approx(1 / rank)
    assert m["hit@1"] == m["recall@1"] == (1.0 if rank <= 1 else 0.0)
    for k in (2, 5, 10):
        assert (
            m[f"both_hit@{k}"] == m[f"hit@{k}"] == m[f"recall@{k}"] == (1.0 if rank <= k else 0.0)
        )


IDCG2 = 1 + 1 / L2(3)  # two gold, ideal ranks 1 and 2


@pytest.mark.parametrize(
    ("ranking", "expected"),
    [
        ([1, 2, 9], 1.0),  # ideal
        ([2, 1, 9], 1.0),  # order among gold does not matter (binary relevance)
        ([1, 9, 2], (1 + 0.5) / IDCG2),
        ([1, 9, 8], 1 / IDCG2),  # one gold missing: not 1.0 even at rank 1
        ([9, 1, 2], (1 / L2(3) + 0.5) / IDCG2),
    ],
)
def test_ndcg_ideal_with_two_gold(ranking, expected):
    m = question_metrics(ranking, {1, 2}, ks=(1,))
    assert m["ndcg@10"] == pytest.approx(expected, abs=1e-12)


def test_ndcg_ideal_is_capped_at_k_when_gold_outnumbers_k():
    # 3 gold, ndcg@2: IDCG = 1 + 1/log2(3) (only 2 slots), so a perfect top 2 is 1.0.
    assert question_metrics([1, 2, 3], {1, 2, 3}, ks=(1,), ndcg_k=2)["ndcg@2"] == 1.0
    m = question_metrics([9, 1, 2, 3], {1, 2, 3}, ks=(1,), ndcg_k=2)
    assert m["ndcg@2"] == pytest.approx((1 / L2(3)) / (1 + 1 / L2(3)), abs=1e-12)


def test_three_gold_both_hit_needs_all_three():
    m = question_metrics([1, 2, 9, 3], {1, 2, 3}, ks=(2, 3, 4))
    assert (m["both_hit@2"], m["both_hit@3"], m["both_hit@4"]) == (0.0, 0.0, 1.0)
    assert m["recall@3"] == pytest.approx(2 / 3)


def test_gold_may_be_any_iterable_and_duplicates_in_gold_count_once():
    assert question_metrics([7, 1], [7, 7], ks=(1,)) == question_metrics([7, 1], {7}, ks=(1,))
    assert question_metrics([7, 1], (g for g in (7, 1)), ks=(2,))["both_hit@2"] == 1.0


def test_ks_need_not_be_sorted():
    a = question_metrics([3, 7, 5, 9], {7, 9}, ks=(10, 1, 2))
    b = question_metrics([3, 7, 5, 9], {7, 9}, ks=(1, 2, 10))
    assert a == b


def test_mrr_counts_every_position_it_is_given_so_the_caller_cuts_at_depth():
    """question_metrics has no own cutoff: MRR@D is defined by the list it receives.
    The runner retrieves exactly `depth` results (SQL LIMIT) and the ranx cross-check
    truncates to depth; a gold at rank 101 is worth 0 once the list is cut at 100."""
    ranking = [*range(1000, 1100), 7]  # gold at rank 101
    assert question_metrics(ranking, {7}, ks=(1,))["mrr"] == pytest.approx(1 / 101)
    assert question_metrics(ranking[:100], {7}, ks=(1,))["mrr"] == 0.0
    at_100 = [*range(1000, 1099), 7]
    assert question_metrics(at_100[:100], {7}, ks=(1,))["mrr"] == pytest.approx(1 / 100)


def test_aggregate_groups_are_consistent_with_overall():
    rng = random.Random(7)
    rows = []
    for _ in range(301):
        ranking, gold = _random_case(rng)
        rows.append((rng.choice(["bridge", "comparison"]), question_metrics(ranking, gold)))
    agg = aggregate(rows)
    assert set(agg) == {"overall", "bridge", "comparison"}
    assert agg["bridge"]["n"] + agg["comparison"]["n"] == agg["overall"]["n"] == 301
    for name in metric_names():
        weighted = sum(agg[g][name] * agg[g]["n"] for g in ("bridge", "comparison"))
        assert agg["overall"][name] == pytest.approx(weighted / 301, abs=1e-12)


def test_aggregate_is_bit_identical_under_any_row_order():
    """Runs with the same run_key must give *identical* metrics (plan M2 acceptance). The
    means use an exactly rounded sum, so the order questions come back from SQL cannot
    move a last bit. A naive running total fails this (ten times 0.1 is 0.9999999999999999).
    Note: since Python 3.12 the built-in sum() of floats is compensated too, and passes."""
    rows = [("bridge", {"x": 0.1}) for _ in range(10)] + [("bridge", {"x": 1 / 3})] * 7
    expected = aggregate(rows)
    assert expected["overall"]["x"] == math.fsum([0.1] * 10 + [1 / 3] * 7) / 17
    rng = random.Random(3)
    for _ in range(20):
        shuffled = rows[:]
        rng.shuffle(shuffled)
        assert aggregate(shuffled) == expected
    assert aggregate([("bridge", {"x": 0.1})] * 10)["overall"]["x"] == 0.1


def test_aggregate_keeps_an_unexpected_type_as_its_own_group():
    agg = aggregate([("bridge", {"m": 1.0}), ("other", {"m": 0.0})])
    assert agg["other"] == {"m": 0.0, "n": 1}
    assert agg["overall"] == {"m": 0.5, "n": 2}
