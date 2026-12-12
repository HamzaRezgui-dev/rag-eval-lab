"""Generation metrics (plan section 9): HotpotQA EM/F1 as in the official script,
citation precision/recall, compliance and the aggregation rules. Hand-computed cases."""

import pytest

from rag_eval_ml.eval import genmetrics as gm


@pytest.mark.parametrize(
    ("raw", "normalized"),
    [
        ("The Beatles", "beatles"),
        ("  A  Tale of Two Cities. ", "tale of two cities"),
        ("an apple, the end!", "apple end"),
        ("U.S.A.", "usa"),  # punctuation removed before articles: no space inserted
        ("Theatre", "theatre"),  # "the" only as a whole word
        ("1,000", "1000"),
        ("Yes", "yes"),
        ("rock-and-roll", "rockandroll"),
        ("Café “Nero”", "café “nero”"),  # only ASCII punctuation, as in the script
    ],
)
def test_normalize_answer_follows_the_official_order(raw, normalized):
    assert gm.normalize_answer(raw) == normalized


def test_exact_match():
    assert gm.exact_match("the Beatles", "Beatles") == 1.0
    assert gm.exact_match("Beatles band", "Beatles") == 0.0
    assert gm.exact_match("566", "566") == 1.0


def test_f1_hand_computed():
    # prediction tokens: [john, lennon, singer]; gold: [john, winston, lennon]
    f1, p, r = gm.f1_precision_recall("John Lennon, singer", "John Winston Lennon")
    assert (p, r) == (2 / 3, 2 / 3)
    assert f1 == pytest.approx(2 / 3)
    # repeated tokens count once per occurrence on both sides (Counter intersection)
    f1, p, r = gm.f1_precision_recall("new new york", "new york")
    assert (p, r) == (2 / 3, 1.0) and f1 == pytest.approx(0.8)


def test_f1_yes_no_rules():
    assert gm.f1_score("yes", "no") == 0.0
    assert gm.f1_score("yes", "yes") == 1.0
    # a yes/no prediction against a span gold scores 0 even with token overlap rules
    assert gm.f1_score("no", "no one") == 0.0
    assert gm.f1_score("no one", "no") == 0.0
    assert gm.f1_score("noanswer", "an answer") == 0.0


def test_f1_without_overlap_or_empty_prediction_is_zero():
    assert gm.f1_score("Paris", "London") == 0.0
    assert gm.f1_score("", "London") == 0.0
    assert gm.f1_score("the", "a") == 0.0  # both normalize to empty


def test_abstention_is_recognized_after_normalization():
    assert gm.is_abstention("not in the passages")
    assert gm.is_abstention("Not in the passages.")
    assert not gm.is_abstention("not in passage 2")


def test_citation_scores():
    assert gm.citation_scores([10, 20], [20, 30]) == {
        "citation_precision": 0.5,
        "citation_recall": 0.5,
    }
    assert gm.citation_scores([], [20, 30]) == {
        "citation_precision": None,
        "citation_recall": 0.0,
    }
    assert gm.citation_scores([20, 20, 30], [20, 30]) == {
        "citation_precision": 1.0,
        "citation_recall": 1.0,
    }
    assert gm.citation_scores([5], []) == {"citation_precision": 0.0, "citation_recall": None}


def test_premise_text():
    assert gm.premise_text([("Alien (film)", "A 1979 film."), ("Ridley Scott", "A director.")]) == (
        "Alien (film). A 1979 film.\n\nRidley Scott. A director."
    )


def test_judge_answered_and_not():
    j = gm.judge("bridge", "answered", "Ridley Scott", "Ridley Scott", [2], [1, 2, 3], [2, 4])
    assert (j.em, j.f1, j.abstained, j.n_citations) == (1.0, 1.0, False, 1)
    assert (j.citation_precision, j.citation_recall, j.gold_in_prompt_recall) == (1.0, 0.5, 0.5)
    bad = gm.judge("bridge", "invalid_output", None, "x", [], [1], [2])
    assert bad.em is None and bad.status == "invalid_output"


def _j(status="answered", em=0.0, f1=0.0, abst=False, cites=1, cp=None, cr=None, h=None, q="b"):
    return gm.Judged(
        qtype=q,
        status=status,
        em=em if status == "answered" else None,
        f1=f1 if status == "answered" else None,
        abstained=abst,
        n_citations=cites,
        citation_precision=cp,
        citation_recall=cr,
        hhem=h,
        hhem_all=h,
    )


def test_aggregate_counts_non_compliant_as_zero_and_excludes_infrastructure_errors():
    items = [
        _j(em=1.0, f1=1.0, cp=1.0, cr=0.5, h=0.9),
        _j(em=0.0, f1=0.5, cp=0.0, cr=0.0, h=0.1),
        _j(abst=True, cites=0, cr=0.0, h=0.7),  # abstention: no HHEM, no precision
        _j(status="invalid_output"),
        _j(status="timeout"),
    ]
    g = gm.aggregate_group(items)
    assert g["n"] == 5 and g["n_answered"] == 3
    assert (g["n_invalid_output"], g["n_truncated"], g["n_infrastructure_errors"]) == (1, 0, 1)
    assert g["compliance_rate"] == 0.75  # 3 of 4 attempted
    assert g["em"] == 0.25 and g["f1"] == 0.375  # over attempted (4)
    six = 1e-6  # aggregates are rounded to 6 decimals
    assert g["em_answered"] == pytest.approx(1 / 3, abs=six)
    assert g["f1_answered"] == 0.5
    assert g["abstention_rate"] == pytest.approx(1 / 3, abs=six)
    assert g["cited_any_rate"] == pytest.approx(2 / 3, abs=six)
    assert g["citation_precision"] == 0.5  # over the 2 answers with citations
    assert g["citation_recall"] == pytest.approx(0.5 / 3, abs=six)  # over the 3 answered
    assert g["hhem"] == 0.5 and g["hhem_n"] == 2  # abstention excluded
    assert g["hhem_ge_0_5_rate"] == 0.5


def test_aggregate_splits_by_type_and_handles_empty_groups():
    out = gm.aggregate([_j(q="bridge", em=1.0, f1=1.0), _j(q="comparison")])
    assert out["overall"]["n"] == 2
    assert out["bridge"]["em"] == 1.0 and out["comparison"]["em"] == 0.0
    empty = gm.aggregate_group([_j(status="timeout")])
    assert empty["compliance_rate"] is None and empty["em"] is None and empty["hhem"] is None
