"""Own metrics == ranx (ADR-010) on hand-built cases, random cases and a recorded run.

Needs the ml-cli venv (ranx); runs in the CI `ml-cli` job with REQUIRE_CLI_TESTS=1.
"""

from __future__ import annotations

import gzip
import json
import random
from pathlib import Path

import pytest

from rag_eval_ml.eval.metrics import Judged, aggregate, question_metrics
from rag_eval_ml.eval.ranx_check import TOLERANCE, cross_check, ranx_per_question

pytestmark = pytest.mark.cli

KS = (1, 2, 5, 10, 20)
DEPTH = 100
DATA = Path(__file__).resolve().parents[1] / "data"

FIXED = [
    Judged("both-found", "bridge", frozenset({7, 9}), (3, 7, 5, 9, 1)),
    Judged("one-missing", "bridge", frozenset({2, 99}), (4, 2, 8)),
    Judged("perfect", "comparison", frozenset({1, 2}), (1, 2, 3)),
    Judged("none-found", "comparison", frozenset({1, 2}), (5, 6, 7, 8)),
    Judged("deep", "bridge", frozenset({1, 2}), (*range(100, 111), 1, 200, 201, 2)),
    Judged("single-gold", "bridge", frozenset({4}), (8, 4)),
    Judged("three-gold", "bridge", frozenset({1, 2, 3}), (9, 3, 8, 1)),
]


def test_fixed_cases_match_ranx_exactly():
    check = cross_check(FIXED, KS, DEPTH)
    assert check["n_questions"] == len(FIXED)
    assert check["max_abs_diff"] <= TOLERANCE


def test_fixed_cases_known_values_through_ranx():
    theirs = ranx_per_question(FIXED, KS, DEPTH)
    assert theirs["both-found"]["mrr"] == 0.5
    assert theirs["one-missing"]["recall@5"] == 0.5
    assert theirs["perfect"]["ndcg@10"] == pytest.approx(1.0)
    assert theirs["deep"]["mrr"] == pytest.approx(1 / 12)


def test_empty_rankings_are_left_to_the_own_module():
    items = [Judged("empty", "bridge", frozenset({1, 2}), ())]
    assert ranx_per_question(items, KS, DEPTH) == {}
    assert all(v == 0.0 for v in question_metrics((), {1, 2}, KS).values())


@pytest.mark.parametrize("seed", range(5))
def test_random_runs_match_ranx(seed):
    rng = random.Random(seed)
    items = []
    for i in range(300):
        pool = list(range(1, 400))
        ranking = tuple(rng.sample(pool, rng.randint(1, DEPTH)))
        gold = frozenset(rng.sample(pool, 2))
        items.append(Judged(f"q{i}", rng.choice(["bridge", "comparison"]), gold, ranking))
    check = cross_check(items, KS, DEPTH)
    assert check["n_questions"] == 300
    assert check["max_abs_diff"] <= TOLERANCE


def test_raw_tied_scores_would_let_ranx_reorder_ties():
    """Why ranx gets rank-derived scores: with the raw (tied) scores, ranx 0.3.21 puts the
    later-inserted / higher id first, while the SQL tie rule puts chunk id 1 first."""
    from ranx import Qrels, Run, evaluate

    qrels = Qrels({"q": {"d1": 1}})
    raw = Run({"q": {"d9": 1.0, "d1": 1.0}})  # tie; SQL order (id asc) would be d1, d9
    evaluate(qrels, raw, ["mrr@100"], save_results_in_run=True)
    ours = question_metrics([1, 9], {1}, KS)["mrr"]
    assert ours == 1.0
    assert raw.scores["mrr@100"]["q"] != ours  # ranx resolved the tie the other way
    fixed = ranx_per_question([Judged("q", "bridge", frozenset({1}), (1, 9))], KS, DEPTH)
    assert fixed["q"]["mrr"] == ours


def _recorded_runs():
    return sorted(DATA.glob("recorded_run_*.json.gz"))


@pytest.mark.parametrize("path", _recorded_runs(), ids=lambda p: p.name)
def test_recorded_run_own_equals_ranx_equals_stored(path):
    """A real stored run (exported from eval_result.gold_ranks): the gold ranks fully
    determine every metric, so a ranking with gold at those ranks and filler elsewhere
    reproduces the run. Own == ranx per question, and own aggregates == stored metrics."""
    rec = json.loads(gzip.decompress(path.read_bytes()))
    depth = rec["depth"]
    items = []
    for q in rec["questions"]:
        ranking = [-(i + 1) for i in range(depth)]  # filler ids, never gold
        for g, r in zip(q["gold"], q["gold_ranks"], strict=True):
            if r is not None:
                ranking[r - 1] = g
        items.append(Judged(q["qid"], q["qtype"], frozenset(q["gold"]), tuple(ranking)))
    assert len(items) == rec["n_questions"]
    check = cross_check(items, rec["ks"], depth)
    assert check["n_questions"] > 0.9 * len(items)  # questions with no gold in depth drop out
    assert check["max_abs_diff"] <= TOLERANCE
    agg = aggregate((it.qtype, question_metrics(it.ranking, it.gold, rec["ks"])) for it in items)
    for group in ("overall", "bridge", "comparison"):
        # Runs recorded before both_hit@1 was dropped (0 by construction) still carry it.
        assert set(rec["metrics"][group]) - set(agg[group]) <= {"both_hit@1"}
        for name, value in agg[group].items():
            assert value == pytest.approx(rec["metrics"][group][name], abs=1e-12), (group, name)


def test_a_recorded_run_is_committed():
    assert _recorded_runs(), "export one with scripts/export_recorded_run.py"
