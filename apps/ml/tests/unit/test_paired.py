"""Paired per-question comparison (eval/paired.py): the sign test against hand-checked
values and the better/worse/tie counting per group."""

import pytest

from rag_eval_ml.eval.paired import paired_counts, sign_test_p


@pytest.mark.parametrize(
    ("better", "worse", "p"),
    [
        (0, 0, 1.0),
        (1, 0, 1.0),  # 2 x 1/2
        (5, 0, 0.0625),  # 2 x 1/32
        (3, 3, 1.0),
        (14, 8, 0.2864),  # 2 x P[X <= 8], X ~ Bin(22, 1/2)
        (39, 7, 1.832e-06),
        (80, 20, 1.116e-09),
    ],
)
def test_exact_two_sided_sign_test(better, worse, p):
    assert sign_test_p(better, worse) == pytest.approx(p, rel=1e-3)
    assert sign_test_p(worse, better) == sign_test_p(better, worse)  # symmetric


def row(qid, qtype, a, b):
    return (qid, qtype, {"mrr": a}, {"mrr": b})


def test_counts_per_group_with_ties_left_out_of_the_test():
    rows = [
        row("q1", "bridge", 0.5, 1.0),  # B better
        row("q2", "bridge", 1.0, 0.5),  # A better
        row("q3", "bridge", 1.0, 1.0),  # tie
        row("q4", "comparison", 0.0, 1.0),  # B better
    ]
    out = paired_counts(rows, ("mrr",))
    assert {k: v for k, v in out["overall"]["mrr"].items() if "p" not in k and "mean" not in k} == {
        "n": 4,
        "b_better": 2,
        "a_better": 1,
        "ties": 1,
    }
    assert out["bridge"]["mrr"]["ties"] == 1 and out["bridge"]["mrr"]["n"] == 3
    assert out["comparison"]["mrr"]["b_better"] == 1
    assert out["overall"]["mrr"]["sign_test_p_two_sided"] == sign_test_p(2, 1)
    assert out["overall"]["mrr"]["mean_b"] == pytest.approx(0.875)
