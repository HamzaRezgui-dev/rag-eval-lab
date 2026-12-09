"""The ci gate (eval/gate.py, `ml eval gate`) at its boundaries (M3 test pass): one
question's worth per group for every possible value, real float noise, tiny groups,
stale baselines of every kind, and the CLI's exit codes with the expensive steps faked.

Exit codes (cmd_eval_gate docstring): 0 pass; 1 regression or stale baseline; 2 setup
error (no model, no database, unreadable baseline)."""

import copy
import json
import types
from pathlib import Path

import psycopg
import pytest

from rag_eval_ml.eval import gate

from .test_gate import BASELINE_FILE


def group(n, value):
    return {"n": n, **dict.fromkeys(gate.GATED_METRICS, value)}


# The gate always checks the three real groups (GATED_GROUPS from code, ADR-038
# amendment). A test about one group size passes it as "g": it becomes `overall`, and
# bridge/comparison get the same constant values on both sides, so they never move.
STEADY = {"bridge": group(80, 0.5), "comparison": group(20, 0.5)}


def baseline_with(groups, stem="fts", config_hash="a" * 64):
    if "g" in groups:
        groups = {"overall": groups["g"], **copy.deepcopy(STEADY)}
    return {
        "schema": gate.BASELINE_SCHEMA,
        "corpus_hash": "c" * 64,
        "metrics": list(gate.GATED_METRICS),
        "groups": list(groups),
        "tolerance": {"abs_min": gate.ABS_MIN, "questions": gate.QUESTIONS},
        "configs": {stem: {"config_hash": config_hash, "embeddings_hashes": {}, "groups": groups}},
    }


# --- one question's worth, exhaustively -----------------------------------------------------


@pytest.mark.parametrize("n", [20, 80, 100])
def test_losing_one_question_never_fails_and_losing_two_always_does(n):
    """Binary metrics move in steps of 1/n. For every starting count c, c -> c-1 must pass
    (float noise included: values are computed as c/n, like the eval's means) and
    c -> c-2 must fail. tolerance(n) = max(0.01, 1/n) = 1/n for these sizes."""
    for c in range(1, n + 1):
        base = baseline_with({"g": group(n, c / n)})
        one = baseline_with({"g": group(n, (c - 1) / n)})
        assert gate.compare(base, one)["passed"], f"n={n}: {c}->{c - 1} failed"
        if c >= 2:
            two = baseline_with({"g": group(n, (c - 2) / n)})
            assert not gate.compare(base, two)["passed"], f"n={n}: {c}->{c - 2} passed"


@pytest.mark.parametrize(
    ("n", "drop", "passed"),
    [
        (100, 0.0100, True),  # overall: exactly the tolerance
        (100, 0.0101, False),
        (100, 0.0108, False),  # the measured title-prefix degradation (dense MRR)
        (80, 0.0125, True),  # bridge
        (80, 0.0126, False),
        (20, 0.0500, True),  # comparison
        (20, 0.0501, False),
    ],
)
def test_just_under_and_just_over_the_tolerance_per_group_size(n, drop, passed):
    base = baseline_with({"g": group(n, 0.9558)})
    cur = baseline_with({"g": group(n, 0.9558 - drop)})
    r = gate.compare(base, cur)
    assert r["passed"] is passed
    overall = {x["status"] for x in r["rows"] if x["group"] == "overall"}
    assert overall == ({"ok"} if passed else {"regressed"})
    assert all(x["status"] == "ok" for x in r["rows"] if x["group"] != "overall")


def test_an_improvement_of_exactly_the_tolerance_is_ok_and_beyond_is_reported():
    base = baseline_with({"g": group(80, 0.5)})
    assert gate.compare(base, baseline_with({"g": group(80, 0.5125)}))["improved"] == []
    r = gate.compare(base, baseline_with({"g": group(80, 0.53)}))
    assert r["passed"] and len(r["improved"]) == len(gate.GATED_METRICS)


@pytest.mark.parametrize(("n", "tol"), [(1, 1.0), (2, 0.5), (3, 1 / 3), (99, 1 / 99), (101, 0.01)])
def test_small_groups_get_one_question_of_slack(n, tol):
    assert gate.tolerance(n) == pytest.approx(tol)


def test_a_one_question_group_cannot_fail_on_metrics_by_design():
    """Pinned so that changing the rule is a visible decision (ADR-038): with n = 1 the
    tolerance is 1.0, so even 1.0 -> 0.0 passes. The ci groups are 100/80/20."""
    base = baseline_with({"g": group(1, 1.0)})
    assert gate.compare(base, baseline_with({"g": group(1, 0.0)}))["passed"]


# --- stale baselines -------------------------------------------------------------------------


def ci_groups(value=0.5):
    return {
        "overall": group(100, value),
        "bridge": group(80, value),
        "comparison": group(20, value),
    }


def test_a_changed_config_hash_fails_even_with_identical_metrics_and_reports_no_rows():
    base = baseline_with(ci_groups())
    cur = baseline_with(ci_groups(0.1), config_hash="b" * 64)  # worse, but not compared
    r = gate.compare(base, cur)
    assert not r["passed"]
    assert r["regressions"] == [] and r["rows"] == []
    assert len(r["problems"]) == 1 and "'fts' changed" in r["problems"][0]


def test_a_regression_in_one_config_names_only_that_config():
    base = baseline_with(ci_groups())
    base["configs"]["hybrid-exact"] = copy.deepcopy(base["configs"]["fts"])
    cur = copy.deepcopy(base)
    cur["configs"]["hybrid-exact"]["groups"]["bridge"]["mrr"] = 0.5 - 2 / 80
    r = gate.compare(base, cur)
    assert not r["passed"]
    assert [(x["config"], x["group"], x["metric"]) for x in r["regressions"]] == [
        ("hybrid-exact", "bridge", "mrr")
    ]


@pytest.mark.parametrize(
    ("mutate", "needle"),
    [
        (lambda b: b["configs"]["fts"]["groups"].pop("bridge"), "fts/bridge: group missing"),
        (lambda b: b["configs"]["fts"]["groups"]["overall"].pop("mrr"), "fts/overall/mrr"),
    ],
)
def test_a_group_or_metric_missing_from_this_run_fails(mutate, needle):
    base = baseline_with(ci_groups())
    cur = copy.deepcopy(base)
    mutate(cur)
    r = gate.compare(base, cur)
    assert not r["passed"] and any(needle in p for p in r["problems"])


def test_an_unknown_baseline_schema_fails():
    base = baseline_with(ci_groups())
    base["schema"] = 2
    r = gate.compare(base, baseline_with(ci_groups()))
    assert not r["passed"] and "schema" in r["problems"][0]


def test_a_baseline_that_gates_fewer_metrics_than_the_gate_is_stale():
    base = baseline_with(ci_groups())
    base["metrics"] = ["mrr"]
    cur = copy.deepcopy(base)
    for g in cur["configs"]["fts"]["groups"].values():
        g["recall@10"] = 0.0  # a collapse the gate should see
    assert not gate.compare(base, cur)["passed"]


@pytest.mark.skipif(not BASELINE_FILE.exists(), reason="no committed baseline")
def test_the_committed_baseline_gates_exactly_the_documented_rule():
    """The comparison takes metrics, groups and tolerance from the file, so a hand edit
    there (e.g. abs_min 0.5) would loosen the gate without touching code. Pin them."""
    b = json.loads(BASELINE_FILE.read_text(encoding="utf-8"))
    assert b["metrics"] == list(gate.GATED_METRICS)
    assert b["groups"] == list(gate.GATED_GROUPS)
    assert b["tolerance"]["abs_min"] == gate.ABS_MIN
    assert b["tolerance"]["questions"] == gate.QUESTIONS
    for entry in b["configs"].values():
        for g in gate.GATED_GROUPS:
            assert set(gate.GATED_METRICS) <= set(entry["groups"][g])


# --- the CLI's exit codes, with ingest/embed/eval faked ---------------------------------------


class FakeConn:
    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def commit(self):
        pass


def outcome(stem, value):
    return types.SimpleNamespace(
        run_id=f"run-{stem}",
        metrics={
            g: group(n, value) for g, n in (("overall", 100), ("bridge", 80), ("comparison", 20))
        },
        record={
            "config_name": stem,
            "config_hash": f"hash-{stem}",
            "search_mode": "exact",
            "embeddings_hashes": {"bge": "v"},
            "corpus_hash": "c" * 64,
            "code_version": "test",
            "host": {"label": "test"},
        },
    )


@pytest.fixture
def fake_gate(monkeypatch, tmp_path):
    """Everything expensive is faked; `values[stem]` is what the 'run' measures."""
    from rag_eval_ml import cli, embed, ingest
    from rag_eval_ml.embedders import loader
    from rag_eval_ml.eval import runner

    values = dict.fromkeys(gate.GATE_CONFIGS, 0.5)
    touched = []

    def connect(autocommit):
        touched.append("db")
        return FakeConn()

    monkeypatch.delenv("REPORT_DIR", raising=False)
    monkeypatch.setattr(cli, "_connect", connect)
    monkeypatch.setattr(cli, "_corpus_id", lambda conn, subset: 1)
    monkeypatch.setattr(cli, "_cache", lambda: tmp_path)
    monkeypatch.setattr(ingest, "load_ci_fixture", lambda d: [])
    monkeypatch.setattr(ingest, "ingest", lambda conn, data, subset: {"skipped": "same hash"})
    monkeypatch.setattr(embed, "embed_corpus", lambda conn, cid, emb: {"skipped": "ready"})
    monkeypatch.setattr(loader, "load_embedder", lambda cache, spec, threads: object())
    monkeypatch.setattr(
        runner,
        "run_retrieval_eval",
        lambda conn, cfg, subset, threads: outcome(cfg_stem(cfg), values[cfg_stem(cfg)]),
    )

    def write_baseline(**overrides):
        base = gate.make_baseline({s: outcome(s, 0.5) for s in gate.GATE_CONFIGS})
        base.update(overrides)
        path = tmp_path / "ci.json"
        path.write_text(json.dumps(base), encoding="utf-8")
        return path

    return types.SimpleNamespace(
        cli=cli, values=values, touched=touched, write_baseline=write_baseline, tmp=tmp_path
    )


STEM_BY_NAME: dict[str, str] = {}


def cfg_stem(cfg) -> str:
    """The gate loads configs by file stem; map the loaded config back to it."""
    if not STEM_BY_NAME:
        from rag_eval_ml.eval.config import load_config

        for stem in gate.GATE_CONFIGS:
            STEM_BY_NAME[load_config(stem).name] = stem
    return STEM_BY_NAME[cfg.name]


def run(fg, *extra):
    return fg.cli.main(["eval", "gate", "--threads", "1", *extra])


def test_exit_0_when_every_config_matches_the_baseline(fake_gate, capsys):
    path = fake_gate.write_baseline()
    assert run(fake_gate, "--baseline", str(path)) == 0
    assert "# Retrieval gate on `ci`: PASS" in capsys.readouterr().out


def test_exit_1_on_a_regression_beyond_one_question(fake_gate, capsys):
    path = fake_gate.write_baseline()
    fake_gate.values["dense-bge-exact"] = 0.5 - 2 / 20  # two comparison questions lost
    assert run(fake_gate, "--baseline", str(path)) == 1
    out = capsys.readouterr().out
    assert "FAIL" in out and "dense-bge-exact" in out


def test_exit_0_on_a_drop_of_exactly_one_question(fake_gate):
    path = fake_gate.write_baseline()
    fake_gate.values["hybrid-exact"] = 0.5 - 1 / 100  # overall: tolerance 0.01 exactly
    assert run(fake_gate, "--baseline", str(path)) == 0


def test_exit_1_on_a_stale_baseline_corpus(fake_gate):
    path = fake_gate.write_baseline(corpus_hash="d" * 64)
    assert run(fake_gate, "--baseline", str(path)) == 1


@pytest.mark.parametrize("stem", ["dense-bge-hnsw", "hybrid", "hybrid-rerank-n20"])
def test_exit_2_for_a_non_exact_or_reranked_config_before_any_work(fake_gate, stem):
    path = fake_gate.write_baseline()
    assert run(fake_gate, "--baseline", str(path), "--configs", stem) == 2
    assert fake_gate.touched == []


def test_exit_2_when_the_model_files_are_missing(fake_gate, monkeypatch):
    from rag_eval_ml.embedders import loader

    def missing(*a):
        raise FileNotFoundError("/cache/BAAI/bge-small-en-v1.5 missing: run fetch")

    monkeypatch.setattr(loader, "load_embedder", missing)
    assert run(fake_gate, "--baseline", str(fake_gate.write_baseline())) == 2


def test_write_baseline_round_trips_into_a_passing_compare(fake_gate):
    target = fake_gate.tmp / "new" / "ci.json"
    assert run(fake_gate, "--baseline", str(target), "--write-baseline") == 0
    written = json.loads(target.read_text(encoding="utf-8"))
    assert "setup" not in written
    assert set(written["configs"]) == set(gate.GATE_CONFIGS)
    assert run(fake_gate, "--baseline", str(target)) == 0


def test_exit_2_when_the_database_is_unreachable(fake_gate, monkeypatch):
    path = fake_gate.write_baseline()

    def down(autocommit):
        raise psycopg.OperationalError("connection refused")

    monkeypatch.setattr(fake_gate.cli, "_connect", down)
    assert run(fake_gate, "--baseline", str(path)) == 2


@pytest.mark.parametrize("content", ["[]", "null", '"ci"'])
def test_a_baseline_that_is_json_but_not_an_object_is_refused_before_any_work(fake_gate, content):
    path = Path(fake_gate.tmp) / "odd.json"
    path.write_text(content, encoding="utf-8")
    code = run(fake_gate, "--baseline", str(path))
    assert fake_gate.touched == [], "the gate did the expensive work first"
    assert code == 2


@pytest.mark.parametrize(
    "tol",
    [
        {"abs_min": 1.0, "questions": 1},  # would let every metric fall to 0
        {"abs_min": 0.01, "questions": 50},
        {"abs_min": 0.0, "questions": 0},  # stricter is refused too: the rule is code
        None,
    ],
)
def test_a_baseline_cannot_change_the_tolerance(tol):
    base = baseline_with(ci_groups())
    if tol is None:
        del base["tolerance"]
    else:
        base["tolerance"] = tol
    assert gate.validate_baseline(base)  # refused up front (CLI exit 2)
    collapsed = copy.deepcopy(base)
    for g in collapsed["configs"]["fts"]["groups"].values():
        for m in gate.GATED_METRICS:
            g[m] = 0.0
    r = gate.compare(base, collapsed)
    assert not r["passed"]
    assert any("tolerance" in p for p in r["problems"])
    assert r["regressions"]  # the code's tolerance still flags the collapse


def test_the_cli_refuses_a_baseline_with_a_loosened_tolerance(fake_gate):
    path = fake_gate.write_baseline()
    b = json.loads(path.read_text(encoding="utf-8"))
    b["tolerance"]["abs_min"] = 1.0
    path.write_text(json.dumps(b), encoding="utf-8")
    assert run(fake_gate, "--baseline", str(path)) == 2
    assert fake_gate.touched == []
