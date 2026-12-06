"""RRF and the rerank reorder (retrieval/fusion.py): fixed lists, hand-computed scores and
known fused orders, including the tie rule."""

import itertools
import math
import random

import pytest

from rag_eval_ml.retrieval.fusion import rerank_order, rrf


def ids(fused):
    return [d for d, _ in fused]


def test_known_fused_order_and_scores_k60():
    fts = [10, 20, 30]
    dense = [30, 40, 10]
    fused = rrf([fts, dense], k=60)
    # 10: 1/61 + 1/63; 30: 1/63 + 1/61 (same multiset -> exact tie, id 10 first);
    # 20: 1/62; 40: 1/62 (tie, id 20 first)
    assert ids(fused) == [10, 30, 20, 40]
    expected = {
        10: 1 / 61 + 1 / 63,
        30: 1 / 63 + 1 / 61,
        20: 1 / 62,
        40: 1 / 62,
    }
    for d, score in fused:
        assert score == pytest.approx(expected[d], abs=1e-15)
    assert fused[0][1] == fused[1][1]  # exact tie, not just close


def test_a_document_in_both_lists_beats_a_single_list_winner():
    # 5 is 2nd and 2nd: 2/62 = 0.03226 > 1/61 = 0.01639 for 1 (first in fts only)
    assert ids(rrf([[1, 5], [2, 5]], k=60)) == [5, 1, 2]


def test_small_k_rewards_top_ranks_more():
    fts = [1, 2, 3, 4]
    dense = [4, 9, 8, 7]
    # k=1: 1 -> 1/2 = 0.5; 4 -> 1/5 + 1/2 = 0.7  => 4 first
    assert ids(rrf([fts, dense], k=1))[:2] == [4, 1]
    # k=60: 4 -> 1/64 + 1/61 = 0.03202; 1 -> 1/61 = 0.01639 => 4 first as well
    assert ids(rrf([fts, dense], k=60))[0] == 4


def test_ties_are_broken_by_chunk_id_ascending():
    # Every document appears once at the same rank in one of three lists.
    fused = rrf([[30], [10], [20]], k=60)
    assert ids(fused) == [10, 20, 30]
    assert len({s for _, s in fused}) == 1


def test_scores_do_not_depend_on_the_order_of_the_input_lists():
    rng = random.Random(7)
    lists = [rng.sample(range(200), 50) for _ in range(3)]
    reference = rrf(lists, k=60)
    for perm in itertools.permutations(lists):
        assert rrf(list(perm), k=60) == reference


def test_permuted_ranks_tie_exactly_and_the_id_decides():
    # 7 has ranks (1, 2, 3), 5 has (3, 1, 2), 6 has (2, 3, 1): equal sums. Left-to-right
    # float addition may round them differently; math.fsum is correctly rounded, so they
    # are bit-for-bit equal and the chunk id orders them.
    fused = rrf([[7, 6, 5], [5, 7, 6], [6, 5, 7]], k=60)
    assert ids(fused) == [5, 6, 7]
    assert fused[0][1] == fused[1][1] == fused[2][1] == math.fsum([1 / 61, 1 / 62, 1 / 63])


def test_empty_and_single_lists():
    assert rrf([], k=60) == []
    assert rrf([[], []], k=60) == []
    assert ids(rrf([[3, 1, 2]], k=60)) == [3, 1, 2]  # one list keeps its order


def test_limit_cuts_after_sorting():
    # 1 and 3: 1/61 + 1/63 = 0.032266 (tie, id order); 2: 2/62 = 0.032258, just below.
    assert ids(rrf([[1, 2, 3], [3, 2, 1]], k=60)) == [1, 3, 2]
    assert ids(rrf([[1, 2, 3], [3, 2, 1]], k=60, limit=2)) == [1, 3]


@pytest.mark.parametrize("bad", [[[1, 1]], [[1, 2], [3, 3]]])
def test_duplicate_ids_in_one_list_are_refused(bad):
    with pytest.raises(ValueError, match="duplicate"):
        rrf(bad)


def test_k_must_be_positive():
    with pytest.raises(ValueError):
        rrf([[1]], k=0)


def test_fused_list_is_the_union_of_its_inputs():
    a, b = [1, 2, 3, 4], [3, 5, 6]
    assert sorted(ids(rrf([a, b]))) == sorted(set(a) | set(b))


# --- rerank_order ------------------------------------------------------------------------


RANKED = [(11, 0.9), (12, 0.8), (13, 0.7), (14, 0.6), (15, 0.5)]


def test_rerank_reorders_the_head_and_keeps_the_tail():
    out = rerank_order(RANKED, [0.1, 3.0, -1.0], top_n=3)
    assert ids(out) == [12, 11, 13, 14, 15]
    assert out[:3] == [(12, 3.0), (11, 0.1), (13, -1.0)]
    assert out[3:] == RANKED[3:]  # tail keeps its RRF scores


def test_rerank_ties_keep_the_incoming_order():
    out = rerank_order(RANKED, [1.0, 2.0, 1.0, 2.0], top_n=4)
    assert ids(out) == [12, 14, 11, 13, 15]


def test_rerank_top_n_larger_than_the_list():
    out = rerank_order(RANKED[:2], [0.0, 1.0], top_n=20)
    assert ids(out) == [12, 11]


def test_rerank_needs_one_score_per_head_item():
    with pytest.raises(ValueError):
        rerank_order(RANKED, [1.0, 2.0], top_n=3)
