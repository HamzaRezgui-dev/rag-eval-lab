"""Relevance-gate calibration rule (PI-6): strictly below every gen200 top-1 score."""

import pytest

from rag_eval_ml.eval import relevance as rel


@pytest.mark.parametrize(
    ("minimum", "threshold"),
    [
        (0.6123, 0.61),
        (0.61, 0.6),  # exactly representable minimum: one step lower, never equal
        (0.5, 0.49),
        (0.016393, 0.016),
        (0.0163, 0.016),
        (3.7, 3.6),
        (12.0, 11.0),
        (0.00099, 0.00098),
    ],
)
def test_threshold_is_two_significant_digits_strictly_below(minimum, threshold):
    t = rel.threshold_below(minimum)
    assert t == pytest.approx(threshold) and t < minimum


@pytest.mark.parametrize("bad", [0.0, -1.0, float("nan"), float("inf")])
def test_threshold_needs_a_positive_finite_minimum(bad):
    with pytest.raises(ValueError):
        rel.threshold_below(bad)


def test_below_counts_strictly_lower_scores_only():
    assert rel.below([0.5, 0.6, None, 0.59], 0.6) == 2


def test_calibrate_no_gen200_question_is_gated():
    out = rel.calibrate([0.70, 0.6123, 0.9], [0.5, 0.65, None], [0.3, 0.61, None, 0.62])
    assert out["threshold"] == 0.61 and out["gen200_below"] == 0
    assert out["margin"] == pytest.approx(0.0023, abs=1e-9)
    assert out["others_below"] == 1  # 0.5
    assert out["offtopic_below"] == 1  # 0.3 (0.61 is not below 0.61)
    assert out["offtopic_no_results"] == 1
    assert out["distribution"]["gen200"]["min"] == 0.6123


def test_calibrate_refuses_a_gen200_question_without_results():
    with pytest.raises(ValueError, match="retrieved nothing"):
        rel.calibrate([0.7, None], [], [])


def test_distribution_percentiles():
    d = rel.distribution([float(i) for i in range(101)] + [None])
    assert (d["n"], d["n_no_results"], d["min"], d["p01"], d["p50"], d["max"]) == (
        102,
        1,
        0.0,
        1.0,
        50.0,
        100.0,
    )
