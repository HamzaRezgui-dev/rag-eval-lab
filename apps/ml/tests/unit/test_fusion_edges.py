"""RRF edge cases beyond test_fusion.py (M3 test pass): k=60 boundaries checked by hand,
a chunk in one list only, lists shorter than the candidate depth, and the exact-tie
boundary where "both lists, deep" meets "one list, top"."""

import pytest

from rag_eval_ml.retrieval.fusion import rerank_order, rrf


def ids(fused):
    return [d for d, _ in fused]


def test_single_list_scores_are_exactly_one_over_k_plus_rank():
    # One contribution: fsum([x]) == x, so the score is the float 1/(60 + r), bit for bit.
    fused = rrf([[9, 4, 7]], k=60)
    assert fused == [(9, 1 / 61), (4, 1 / 62), (7, 1 / 63)]


def test_hand_checked_mixed_lists_k60():
    # fts = [a=1, b=2, c=3], dense = [c=3, d=4]
    #   3: 1/63 + 1/61 = 0.0322664...   (both lists)
    #   1: 1/61        = 0.0163934...   (fts only, rank 1)
    #   2: 1/62        = 0.0161290...   (fts only, rank 2)
    #   4: 1/62        = 0.0161290...   (dense only, rank 2) -> exact tie with 2, id 2 first
    fused = rrf([[1, 2, 3], [3, 4]], k=60)
    assert ids(fused) == [3, 1, 2, 4]
    assert fused[0][1] == pytest.approx(0.0322664, abs=1e-7)
    assert fused[1][1] == pytest.approx(0.0163934, abs=1e-7)
    assert fused[2][1] == fused[3][1] == 1 / 62


def filler(start, n):
    return list(range(start, start + n))


@pytest.mark.parametrize(
    ("depth", "expected_first"),
    [
        # Doc 1 is rank 1 in fts only: 1/61. Doc 2 sits at rank `depth` in BOTH lists:
        # 2/(60 + depth). 2/(60 + 61) = 0.016529 > 1/61 = 0.016393 -> doc 2 wins.
        (61, 2),
        # 2/122 == 1/61 exactly in binary floating point (dividing by 2 is exact), so
        # this is a true tie and the chunk id decides: doc 1 first.
        (62, 1),
        # 2/123 = 0.016260 < 1/61 -> the single-list winner stays first.
        (63, 1),
    ],
)
def test_where_both_lists_deep_meets_one_list_top(depth, expected_first):
    fts = [1, *filler(1000, depth - 2), 2]  # doc 2 at rank `depth`
    dense = [*filler(5000, depth - 1), 2]  # doc 2 at rank `depth`, doc 1 absent
    assert fts.index(2) + 1 == depth and dense.index(2) + 1 == depth
    fused = rrf([fts, dense], k=60)
    assert ids(fused)[0] == expected_first
    if depth == 62:
        assert fused[0][1] == fused[1][1] == 1 / 61


def test_lists_shorter_than_the_candidate_depth_fuse_what_exists():
    # Hybrid asks each retriever for 50 candidates; a small or sparse corpus can return
    # fewer (FTS often returns 0-3 for a rare-word query). The fused list is the union.
    fused = rrf([[], [8, 6]], k=60)
    assert fused == [(8, 1 / 61), (6, 1 / 62)]
    assert rrf([[5], []], k=60, limit=10) == [(5, 1 / 61)]


def test_limit_larger_than_the_union_returns_the_union():
    assert ids(rrf([[1, 2], [2, 3]], k=60, limit=50)) == [2, 1, 3]


def test_the_same_id_in_two_lists_is_not_a_duplicate():
    # Duplicates are refused within one list only; across lists they are the point of RRF.
    fused = rrf([[4], [4], [4]], k=60)
    assert fused == [(4, pytest.approx(3 / 61, abs=1e-15))]


def test_k_changes_scores_but_a_doc_first_in_every_list_stays_first():
    lists = [[7, 1, 2], [7, 3, 1], [7, 2, 3]]
    for k in (1, 10, 60, 1000):
        assert ids(rrf(lists, k=k))[0] == 7


def test_rerank_with_top_n_zero_changes_nothing():
    ranked = [(1, 0.5), (2, 0.4)]
    assert rerank_order(ranked, [], top_n=0) == ranked


def test_rerank_of_an_empty_list():
    assert rerank_order([], [], top_n=20) == []
