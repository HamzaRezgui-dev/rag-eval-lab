"""M3: hybrid and hybrid_rerank eval runs on the ci subset, and the dashboard read
queries (tests/contract/runs_queries.sql) run as `api_ro` against them.

The reranker is a fake with a known scoring rule (no torch here), so the reorder of the
head and the untouched tail can be checked exactly; the real cross-encoder is covered
by the cli tests and the dev2000 runs.
"""

from __future__ import annotations

import re
from pathlib import Path

import psycopg
import pytest

from rag_eval_ml.eval.config import RetrievalConfig
from rag_eval_ml.eval.runner import EvalSetupError, run_retrieval_eval

from .conftest import connect
from .synthetic import ops_vec_conn

QUERIES_FILE = Path(__file__).resolve().parents[1] / "contract" / "runs_queries.sql"

FTS = RetrievalConfig(name="fts", retriever="fts", search_mode="fts")
HYBRID = RetrievalConfig(
    name="hybrid",
    retriever="hybrid",
    embedder="synthetic",
    search_mode="exact",
    rrf_k=60,
    candidates=50,
    description="hybrid test",
)
RERANK = RetrievalConfig(
    name="hybrid_rerank",
    retriever="hybrid",
    embedder="synthetic",
    search_mode="exact",
    rrf_k=60,
    candidates=50,
    rerank={"model": "granite-reranker", "top_n": 5},
)


class ShortestFirst:
    """Fake reranker: shorter passages score higher (a rule unrelated to relevance)."""

    REVISION = {"hf_repo": "test/fake-reranker", "runtime": "fake"}  # noqa: RUF012

    def __init__(self):
        self.calls = 0
        self.revision_info = dict(self.REVISION)

    def score(self, query, passages):
        self.calls += 1
        return [-float(len(p)) for p in passages]


def load_queries() -> dict[str, str]:
    text = QUERIES_FILE.read_text(encoding="utf-8")
    out = {}
    for block in re.split(r"^-- name: ", text, flags=re.M)[1:]:
        name, body = block.split("\n", 1)
        sql = "\n".join(line for line in body.splitlines() if not line.startswith("--"))
        out[name.strip()] = sql.strip().rstrip(";")
    return out


QUERIES = load_queries()


def run_sql(conn, name: str, *params):
    """Run a $n-style query (node-postgres) through psycopg's %s placeholders."""
    sql = QUERIES[name]
    order = [int(n) for n in re.findall(r"\$(\d+)", sql)]
    cur = conn.execute(re.sub(r"\$\d+", "%s", sql), [params[n - 1] for n in order])
    cols = [d.name for d in cur.description]
    return [dict(zip(cols, row, strict=True)) for row in cur.fetchall()]


@pytest.fixture(scope="module")
def runs(embedded):
    from rag_eval_ml.embedders.registry import REGISTRY

    from .synthetic import SYNTH

    REGISTRY["synthetic"] = SYNTH  # module scope (monkeypatch is function-scoped)
    reranker = ShortestFirst()
    try:
        with ops_vec_conn(autocommit=True) as conn:
            fts = run_retrieval_eval(conn, FTS, "ci")
            hybrid = run_retrieval_eval(conn, HYBRID, "ci")
            rerank = run_retrieval_eval(conn, RERANK, "ci", reranker=reranker)
    finally:
        REGISTRY.pop("synthetic", None)
    return {"fts": fts, "hybrid": hybrid, "rerank": rerank, "reranker": reranker}


@pytest.fixture
def api():
    with connect("api_ro") as conn:
        yield conn


# --- the runs themselves -----------------------------------------------------------------


def test_hybrid_runs_are_complete_with_their_config_and_cross_check(runs, api):
    for key in ("hybrid", "rerank"):
        out = runs[key]
        row = run_sql(api, "get_run", out.run_id)[0]
        assert row["config"]["retriever"] == "hybrid"
        assert row["config"]["rrf_k"] == 60 and row["config"]["candidates"] == 50
        assert row["metrics"]["ranx_check"]["status"] in ("pass", "skipped")
        assert row["metrics"]["overall"]["n"] == 100
    # The synthetic embedder is not a live one, so neither run is live here (the bge
    # hybrid is: unit test test_hybrid_fields_enter_the_hash_and_the_live_flag).
    assert run_sql(api, "get_run", runs["hybrid"].run_id)[0]["live_available"] is False
    rr = run_sql(api, "get_run", runs["rerank"].run_id)[0]
    assert rr["live_available"] is False  # offline only (ADR-027)
    assert rr["config"]["rerank"] == {"model": "granite-reranker", "top_n": 5}
    assert rr["model_revisions"]["granite-reranker"] == ShortestFirst.REVISION


def test_rerank_reorders_exactly_the_head_of_the_hybrid_list(runs, api):
    """Same questions, same fused list: the first 5 ids are the hybrid run's first 5,
    sorted shortest passage first (ties: hybrid order); ranks 6..20 are unchanged."""
    assert runs["reranker"].calls == 100
    with connect("ml_ro") as conn:
        pairs = conn.execute(
            "SELECT h.ranked_chunk_ids, r.ranked_chunk_ids FROM eval_result h "
            "JOIN eval_result r ON r.question_id = h.question_id "
            "WHERE h.run_id = %s AND r.run_id = %s",
            (runs["hybrid"].run_id, runs["rerank"].run_id),
        ).fetchall()
        lengths = dict(
            conn.execute("SELECT id, length(title || '. ' || text) FROM chunk").fetchall()
        )
    assert len(pairs) == 100
    for hyb, rer in pairs:
        head = sorted(range(5), key=lambda i: (lengths[hyb[i]], i))
        assert list(rer[:5]) == [hyb[i] for i in head]
        assert list(rer[5:]) == list(hyb[5:])


def test_rerank_timings_are_recorded_per_question(runs, api):
    rows = run_sql(api, "run_results", runs["rerank"].run_id, None, None, 10, 50, 0)
    assert {"retrieval_ms", "fts_ms", "dense_ms", "fuse_ms", "rerank_ms"} <= set(rows[0]["timings"])


def test_a_rerank_config_without_a_reranker_is_refused_before_any_row(embedded):
    with ops_vec_conn(autocommit=True) as conn:
        n = conn.execute("SELECT count(*) FROM eval_run").fetchone()[0]
        with pytest.raises(EvalSetupError):
            run_retrieval_eval(conn, RERANK, "ci")
        assert conn.execute("SELECT count(*) FROM eval_run").fetchone()[0] == n


# --- dashboard queries as api_ro ------------------------------------------------------------


def test_every_named_query_is_covered():
    assert set(QUERIES) == {
        "list_runs",
        "count_runs",
        "latest_runs",
        "get_run",
        "compare_runs",
        "run_results",
        "count_run_results",
        "missed_summary",
    }


def test_list_and_count_runs(runs, api):
    ids = {str(runs[k].run_id) for k in ("fts", "hybrid", "rerank")}
    listed = run_sql(api, "list_runs", "retrieval", "ci", 50, 0)
    assert ids <= {str(r["id"]) for r in listed}
    assert all(r["kind"] == "retrieval" and r["subset"] == "ci" for r in listed)
    created = [r["created_at"] for r in listed]
    assert created == sorted(created, reverse=True)
    total = run_sql(api, "count_runs", "retrieval", "ci")[0]["total"]
    assert total >= len(listed) >= 3
    assert run_sql(api, "list_runs", None, "dev2000", 50, 0) == []
    assert len(run_sql(api, "list_runs", None, None, 2, 0)) == 2


def test_latest_runs_has_one_row_per_config(runs, api):
    rows = run_sql(api, "latest_runs", "ci")
    keys = [(r["subset"], r["config_name"], r["search_mode"], r["config_hash"]) for r in rows]
    assert len(keys) == len(set(keys))
    hybrid = [r for r in rows if r["config_hash"] == HYBRID.config_hash]
    assert [str(r["id"]) for r in hybrid] == [str(runs["hybrid"].run_id)]


def test_compare_runs_gives_b_minus_a_for_every_metric_and_group(runs, api):
    a, b = runs["fts"], runs["hybrid"]
    rows = run_sql(api, "compare_runs", a.run_id, b.run_id)
    groups = {r["grp"] for r in rows}
    assert groups == {"overall", "bridge", "comparison"}
    for r in rows:
        assert r["a"] == pytest.approx(a.metrics[r["grp"]][r["metric"]])
        assert r["b"] == pytest.approx(b.metrics[r["grp"]][r["metric"]])
        assert r["delta"] == pytest.approx(r["b"] - r["a"])
        assert r["same_corpus"] is True
    names = {r["metric"] for r in rows}
    assert {"n", "mrr", "ndcg@10", "both_hit@5", "recall@10"} <= names
    assert "latency_ms" not in names and "depth" not in names
    assert run_sql(api, "compare_runs", a.run_id, "00000000-0000-0000-0000-000000000000") == []


@pytest.mark.parametrize("k", [2, 5, 10])
@pytest.mark.parametrize("qtype", [None, "bridge", "comparison"])
def test_missed_filters_agree_with_the_per_question_metrics(runs, api, k, qtype):
    run_id = runs["hybrid"].run_id
    every = run_sql(api, "run_results", run_id, qtype, None, k, 50, 0)
    every += run_sql(api, "run_results", run_id, qtype, None, k, 50, 50)
    assert len(every) == run_sql(api, "count_run_results", run_id, qtype, None, k)[0]["total"]
    both = {r["question_id"] for r in every if r["metrics"][f"hit@{k}"] == 0}
    one = {
        r["question_id"]
        for r in every
        if r["metrics"][f"hit@{k}"] == 1 and r["metrics"][f"both_hit@{k}"] == 0
    }
    for missed, expected in (("both", both), ("one", one)):
        rows = run_sql(api, "run_results", run_id, qtype, missed, k, 50, 0)
        rows += run_sql(api, "run_results", run_id, qtype, missed, k, 50, 50)
        assert {r["question_id"] for r in rows} == expected
        count = run_sql(api, "count_run_results", run_id, qtype, missed, k)[0]["total"]
        assert count == len(expected)
    if qtype:
        assert all(r["qtype"] == qtype for r in every)


def test_run_results_rows_carry_titles_aligned_with_ids(runs, api):
    rows = run_sql(api, "run_results", runs["fts"].run_id, None, None, 10, 50, 0)
    assert len(rows) == 50
    ids = [r["question_id"] for r in rows]
    assert len(set(ids)) == 50
    with connect("ml_ro") as conn:
        title = dict(conn.execute("SELECT id, title FROM chunk").fetchall())
    for r in rows:
        assert r["ranked_titles"] == [title[c] for c in r["ranked_chunk_ids"]]
        assert r["gold_titles"] == [title[c] for c in r["gold_chunk_ids"]]
        assert len(r["gold_ranks"]) == len(r["gold_chunk_ids"]) == 2
        assert len(r["scores"]) == len(r["ranked_chunk_ids"]) <= 20
        assert r["question"] and r["answer"] is not None


def test_missed_summary_matches_the_aggregate_metrics(runs, api):
    out = runs["hybrid"]
    for k in (5, 10):
        rows = run_sql(api, "missed_summary", out.run_id, k)
        for r in rows:
            g = out.metrics[r["qtype"]]
            assert r["n"] == g["n"] == r["found_all"] + r["missed_one"] + r["missed_both"]
            assert r["found_all"] / r["n"] == pytest.approx(g[f"both_hit@{k}"])
            assert (r["n"] - r["missed_both"]) / r["n"] == pytest.approx(g[f"hit@{k}"])


def test_api_ro_reads_runs_but_cannot_write_them(runs, api):
    with pytest.raises(psycopg.errors.InsufficientPrivilege):
        api.execute("DELETE FROM eval_result")
    with pytest.raises(psycopg.errors.InsufficientPrivilege):
        api.execute("UPDATE eval_run SET notes = 'x'")
    with pytest.raises(psycopg.errors.InsufficientPrivilege):
        api.execute(
            "INSERT INTO eval_result (run_id, question_id, ranked_chunk_ids, scores, "
            "gold_chunk_ids, gold_ranks, metrics) SELECT run_id, question_id, "
            "ranked_chunk_ids, scores, gold_chunk_ids, gold_ranks, metrics FROM eval_result "
            "LIMIT 1"
        )


def test_a_fixed_sample_is_stratified_reproducible_and_labeled(embedded):
    sample_cfg = RetrievalConfig(name="fts", retriever="fts", search_mode="fts", depth=50)
    with ops_vec_conn(autocommit=True) as conn:
        a = run_retrieval_eval(conn, sample_cfg, "ci", sample=40)
        b = run_retrieval_eval(conn, sample_cfg, "ci", sample=40)
        full = run_retrieval_eval(conn, sample_cfg, "ci")
        qa = {
            r[0]
            for r in conn.execute(
                "SELECT question_id FROM eval_result WHERE run_id = %s", (a.run_id,)
            )
        }
        qb = {
            r[0]
            for r in conn.execute(
                "SELECT question_id FROM eval_result WHERE run_id = %s", (b.run_id,)
            )
        }
    assert a.subset == "ci/sample40" and a.record["n_questions"] == 40
    assert qa == qb  # same questions every time
    assert a.metrics["bridge"]["n"] == 32 and a.metrics["comparison"]["n"] == 8  # 80/20 kept
    assert a.record["run_key"] == b.record["run_key"] != full.record["run_key"]
    from rag_eval_ml.eval.runner import max_metric_diff

    assert max_metric_diff(a.metrics, b.metrics) == 0.0
    assert [p["id"] for p in b.same_key_runs] == [a.run_id]


def test_compare_runs_pairs_every_question_and_counts_add_up(runs):
    from rag_eval_ml.eval.paired import CompareError, compare_runs

    with ops_vec_conn(autocommit=True) as conn:
        out = compare_runs(conn, runs["fts"].run_id, runs["hybrid"].run_id)
        assert out["n_paired"] == 100
        for group, n in (("overall", 100), ("bridge", 80), ("comparison", 20)):
            for c in out["groups"][group].values():
                assert c["n"] == n == c["b_better"] + c["a_better"] + c["ties"]
        mrr = out["groups"]["overall"]["mrr"]
        assert mrr["mean_a"] == pytest.approx(runs["fts"].metrics["overall"]["mrr"])
        assert mrr["mean_b"] == pytest.approx(runs["hybrid"].metrics["overall"]["mrr"])
        same = compare_runs(conn, runs["fts"].run_id, runs["fts"].run_id)
        assert all(c["ties"] == c["n"] for c in same["groups"]["overall"].values())
        with pytest.raises(CompareError):
            compare_runs(conn, runs["fts"].run_id, "00000000-0000-0000-0000-000000000000")


def test_a_question_without_gold_is_never_found_all_nor_missed(runs):
    """Zero gold paragraphs (possible in the ci fixture tests, ingest lost them): n_found 0
    and cardinality 0 used to count it as both found_all and missed_both."""
    with ops_vec_conn(autocommit=False) as conn, conn.transaction(force_rollback=True):
        src = runs["fts"].run_id
        run_id = conn.execute(
            "INSERT INTO eval_run (kind, config_name, config, config_hash, corpus_id, "
            "corpus_hash, corpus_size, subset, n_questions, code_version, search_mode, "
            "run_key, live_available, status) SELECT kind, 'zero-gold', config, config_hash, "
            "corpus_id, corpus_hash, corpus_size, subset, 1, code_version, search_mode, "
            "run_key, live_available, 'complete' FROM eval_run WHERE id = %s RETURNING id",
            (src,),
        ).fetchone()[0]
        conn.execute(
            "INSERT INTO eval_result (run_id, question_id, ranked_chunk_ids, scores, "
            "gold_chunk_ids, gold_ranks, metrics) SELECT %s, question_id, ranked_chunk_ids, "
            "scores, '{}', '{}', metrics FROM eval_result WHERE run_id = %s LIMIT 1",
            (run_id, src),
        )
        summary = run_sql(conn, "missed_summary", run_id, 10)
        assert len(summary) == 1
        assert (summary[0]["n"], summary[0]["found_all"]) == (1, 0)
        assert (summary[0]["missed_one"], summary[0]["missed_both"]) == (0, 0)
        for missed in ("one", "both"):
            assert run_sql(conn, "run_results", run_id, None, missed, 10, 50, 0) == []
            assert run_sql(conn, "count_run_results", run_id, None, missed, 10)[0]["total"] == 0
        assert len(run_sql(conn, "run_results", run_id, None, None, 10, 50, 0)) == 1
