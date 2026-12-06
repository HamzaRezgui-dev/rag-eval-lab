"""The ci regression gate's comparison rule (eval/gate.py), with hand-built baselines."""

import copy
import json
from pathlib import Path

import pytest

from rag_eval_ml.eval import gate

_PARENTS = Path(__file__).resolve().parents
REPO = _PARENTS[4] if len(_PARENTS) > 4 else Path("/nonexistent")
BASELINE_FILE = REPO / "eval" / "baselines" / "ci.json"
if not BASELINE_FILE.exists():
    BASELINE_FILE = Path("/app/eval/baselines/ci.json")


def groups(overall=0.5, bridge=0.5, comparison=0.5):
    vals = {"overall": (100, overall), "bridge": (80, bridge), "comparison": (20, comparison)}
    return {g: {"n": n, **{m: v for m in gate.GATED_METRICS}} for g, (n, v) in vals.items()}


def baseline(**kw):
    return {
        "schema": 1,
        "corpus_hash": "c" * 64,
        "metrics": list(gate.GATED_METRICS),
        "groups": list(gate.GATED_GROUPS),
        "tolerance": {"abs_min": 0.01, "questions": 1},
        "configs": {
            "fts": {"config_hash": "a" * 64, "embeddings_hashes": {}, "groups": groups(**kw)}
        },
    }


def test_tolerance_is_one_question_but_never_below_0_01():
    assert gate.tolerance(100) == 0.01
    assert gate.tolerance(80) == pytest.approx(0.0125)
    assert gate.tolerance(20) == pytest.approx(0.05)
    assert gate.tolerance(2000) == 0.01  # 1/2000 is smaller: abs_min wins
    assert gate.tolerance(0) == 0.01


def test_identical_metrics_pass():
    b = baseline()
    r = gate.compare(b, copy.deepcopy(b))
    assert r["passed"] and not r["regressions"] and not r["problems"]
    assert len(r["rows"]) == 3 * len(gate.GATED_METRICS)


def test_a_drop_of_exactly_one_question_passes_and_one_more_fails():
    b = baseline()
    one = baseline(comparison=0.5 - 1 / 20)  # one comparison question lost: allowed
    assert gate.compare(b, one)["passed"]
    two = baseline(comparison=0.5 - 2 / 20)
    r = gate.compare(b, two)
    assert not r["passed"]
    assert {(x["group"], x["metric"]) for x in r["regressions"]} == {
        ("comparison", m) for m in gate.GATED_METRICS
    }


def test_overall_regression_of_two_questions_fails():
    r = gate.compare(baseline(), baseline(overall=0.48))
    assert not r["passed"]
    assert {x["group"] for x in r["regressions"]} == {"overall"}


def test_improvements_do_not_fail_but_are_reported():
    r = gate.compare(baseline(), baseline(bridge=0.6))
    assert r["passed"]
    assert {x["group"] for x in r["improved"]} == {"bridge"}


def test_a_changed_config_or_corpus_fails_as_a_stale_baseline():
    b = baseline()
    cur = copy.deepcopy(b)
    cur["configs"]["fts"]["config_hash"] = "b" * 64
    r = gate.compare(b, cur)
    assert not r["passed"] and "changed" in r["problems"][0]
    cur = copy.deepcopy(b)
    cur["corpus_hash"] = "d" * 64
    assert not gate.compare(b, cur)["passed"]


def test_missing_configs_on_either_side_fail():
    b = baseline()
    cur = copy.deepcopy(b)
    cur["configs"]["hybrid-exact"] = cur["configs"]["fts"]
    assert "missing from baseline" in gate.compare(b, cur)["problems"][0]
    assert "missing from this run" in gate.compare(cur, b)["problems"][0]


def test_group_size_change_fails():
    b = baseline()
    cur = copy.deepcopy(b)
    cur["configs"]["fts"]["groups"]["bridge"]["n"] = 79
    assert not gate.compare(b, cur)["passed"]


def test_different_vectors_are_reported_not_failed():
    b = baseline()
    cur = copy.deepcopy(b)
    cur["configs"]["fts"]["embeddings_hashes"] = {"bge": {"embeddings_hash": "x"}}
    r = gate.compare(b, cur)
    assert r["passed"]
    assert any(x["metric"] == "embeddings_hashes" for x in r["rows"])


def test_report_names_the_verdict():
    text = gate.report_md(gate.compare(baseline(), baseline(overall=0.4)), {"host": {}})
    assert text.startswith("# Retrieval gate on `ci`: FAIL")
    assert "regressed" in text


@pytest.mark.skipif(not BASELINE_FILE.exists(), reason="no committed baseline")
def test_the_committed_baseline_is_complete_and_uses_exact_configs():
    from rag_eval_ml.eval.config import load_config

    b = json.loads(BASELINE_FILE.read_text(encoding="utf-8"))
    assert b["schema"] == gate.BASELINE_SCHEMA and b["subset"] == "ci"
    assert set(b["configs"]) == set(gate.GATE_CONFIGS)
    for stem, entry in b["configs"].items():
        cfg = load_config(stem)
        assert entry["config_hash"] == cfg.config_hash, f"{stem}: baseline is stale"
        assert cfg.search_mode in ("fts", "exact") and cfg.rerank is None
        assert [entry["groups"][g]["n"] for g in gate.GATED_GROUPS] == [100, 80, 20]
    assert gate.compare(b, b)["passed"]


def test_the_cli_refuses_a_missing_baseline_before_any_work(tmp_path, monkeypatch):
    from rag_eval_ml import cli

    def no_db(*a, **k):
        raise AssertionError("the gate touched the database before reading its baseline")

    monkeypatch.setattr(cli, "_connect", no_db)
    assert cli.main(["eval", "gate", "--baseline", str(tmp_path / "missing.json")]) == 2
    (tmp_path / "bad.json").write_text("{not json", encoding="utf-8")
    assert cli.main(["eval", "gate", "--baseline", str(tmp_path / "bad.json")]) == 2
