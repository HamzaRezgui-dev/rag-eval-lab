"""eval_run completeness and consistency, failure recording, the depth cut, and how
ingest versioning interacts with stored runs (replace, cascade, idempotence).

Tests that re-ingest work in one ops transaction that is rolled back, so the shared
`ci` corpus, its embeddings and runs are unchanged for other modules. The outer block
must be `conn.transaction(force_rollback=True)`: if `ingest()` is the first statement on
a fresh connection, its own `conn.transaction()` is the outermost one and COMMITS.
"""

from __future__ import annotations

import copy
import hashlib
import json

import pytest

from rag_eval_ml.eval import runner
from rag_eval_ml.eval.config import RetrievalConfig
from rag_eval_ml.eval.runner import EvalSetupError, compute_run_key, run_retrieval_eval
from rag_eval_ml.ingest import Source, ingest, load_ci_fixture
from rag_eval_ml.tokens import TokenCounts

from .conftest import connect
from .synthetic import SYNTH, ops_vec_conn

HNSW_CFG = RetrievalConfig(
    name="dense:synthetic",
    description="versioning test",
    retriever="dense",
    embedder="synthetic",
    search_mode="hnsw",
    ef_search=120,
)
FTS = RetrievalConfig(name="fts", retriever="fts", search_mode="fts")
RUN_COLUMNS = (
    "kind, config_name, config, config_hash, corpus_id, corpus_hash, corpus_size, subset, "
    "n_questions, code_version, model_revisions, host, embedding_set_ids, embeddings_hashes, "
    "search_mode, run_key, live_available, metrics, status, duration_ms, notes"
)


def _run(cfg, subset="ci"):
    with ops_vec_conn(autocommit=True) as conn:
        return run_retrieval_eval(conn, cfg, subset, threads=3)


def _row(run_id):
    with connect("ml_ro") as conn:
        cur = conn.execute(f"SELECT {RUN_COLUMNS} FROM eval_run WHERE id = %s", (run_id,))
        names = [d.name for d in cur.description]
        return dict(zip(names, cur.fetchone(), strict=True))


def _results(run_id):
    with connect("ml_ro") as conn:
        return conn.execute(
            "SELECT question_id, ranked_chunk_ids, scores, gold_chunk_ids, gold_ranks, metrics, "
            "timings FROM eval_result WHERE run_id = %s ORDER BY question_id",
            (run_id,),
        ).fetchall()


# --- versioning fields ---------------------------------------------------------------------


def test_hnsw_run_records_every_versioning_field_consistently(
    embedded, synthetic_registered, monkeypatch
):
    monkeypatch.setenv("CODE_VERSION", "0123abcd-test")
    monkeypatch.setenv("HOST_LABEL", "m2 test host")
    out = _run(HNSW_CFG)
    row = _row(out.run_id)
    with connect("ml_ro") as conn:
        corpus_hash, n_chunks = conn.execute(
            "SELECT corpus_hash, n_chunks FROM corpus WHERE id = %s", (row["corpus_id"],)
        ).fetchone()
        set_id, emb_hash, q_hash, index_params = conn.execute(
            "SELECT id, embeddings_hash, question_embeddings_hash, index_params "
            "FROM embedding_set WHERE corpus_id = %s AND embedder_id = %s",
            (row["corpus_id"], SYNTH.id),
        ).fetchone()
        index_oid, index_relfilenode = conn.execute(
            "SELECT oid::bigint, relfilenode::bigint FROM pg_class "
            "WHERE oid = to_regclass('rag.' || embedding_index_name(%s))",
            (SYNTH.id,),
        ).fetchone()

    assert row["status"] == "complete" and row["notes"] is None and row["kind"] == "retrieval"
    # config: stored in full, hash recomputable from what is stored (description excluded)
    assert row["config_name"] == "dense:synthetic"
    assert row["config"]["description"] == "versioning test"
    assert row["config"]["ef_search"] == 120 and row["config"]["depth"] == 100
    canonical = {k: v for k, v in row["config"].items() if k != "description"}
    blob = json.dumps(canonical, sort_keys=True, separators=(",", ":")).encode()
    assert row["config_hash"] == hashlib.sha256(blob).hexdigest() == HNSW_CFG.config_hash
    # corpus
    assert (row["corpus_hash"], row["corpus_size"]) == (corpus_hash, n_chunks)
    assert row["subset"] == "ci" and row["n_questions"] == 100
    # code, host, models
    assert row["code_version"] == "0123abcd-test"
    host = row["host"]
    assert host["label"] == "m2 test host" and host["threads"] == 3
    assert host["postgres"] and host["pgvector"] and host["logical_cpus"] and host["python"]
    assert {"cpu_model", "mem_total_mb", "avx2", "kernel", "container_mem_limit_mb"} <= set(host)
    assert row["model_revisions"]["dataset"]["hotpotqa"] == embedded_revision()
    assert row["model_revisions"][SYNTH.id] == SYNTH.revision_info()
    # embeddings: the exact set, its hashes, and the index parameters it was searched with
    assert row["embedding_set_ids"] == [set_id]
    assert row["embeddings_hashes"] == {
        SYNTH.id: {
            "embeddings_hash": emb_hash,
            "question_embeddings_hash": q_hash,
            "index_params": {
                "m": index_params["m"],
                "ef_construction": index_params["ef_construction"],
                # identifies the graph build: a rebuilt index gives another run_key
                "build_id": index_params["build_id"],
                "index_oid": index_oid,
                "index_relfilenode": index_relfilenode,
            },
        }
    }
    assert len(index_params["build_id"]) == 32
    assert index_oid > 0 and index_relfilenode > 0
    assert row["search_mode"] == "hnsw" and row["live_available"] is False
    # run_key is recomputable from the stored fields alone
    assert row["run_key"] == compute_run_key(
        row["corpus_hash"],
        row["embeddings_hashes"],
        row["config_hash"],
        row["code_version"],
        row["search_mode"],
    )
    # metrics envelope
    m = row["metrics"]
    assert m["depth"] == 100 and m["latency_ms"]["host_label"] == "m2 test host"
    assert m["overall"]["n"] == 100 and m["ranx_check"]["status"] in ("pass", "skipped")
    assert row["duration_ms"] is not None and row["duration_ms"] >= 0
    # one result row per question, top 20 kept, scores in rank order
    results = _results(out.run_id)
    assert len(results) == 100
    for _, ranked, scores, gold, gold_ranks, qm, timings in results:
        assert len(ranked) == len(scores) == 20 and len(set(ranked)) == 20
        assert scores == sorted(scores, reverse=True)
        assert len(gold) == len(gold_ranks) == 2 and gold == sorted(gold)
        assert set(qm) >= {"mrr", "ndcg@10", "recall@20", "both_hit@20"}
        assert timings["retrieval_ms"] >= 0


def embedded_revision() -> str:
    from rag_eval_ml.pins import HOTPOTQA

    return HOTPOTQA.revision


def test_run_key_separates_code_versions_and_configs(embedded, synthetic_registered, monkeypatch):
    monkeypatch.setenv("CODE_VERSION", "aaaa")
    a = _run(HNSW_CFG)
    monkeypatch.setenv("CODE_VERSION", "bbbb")
    b = _run(HNSW_CFG)
    c = _run(HNSW_CFG.model_copy(update={"ef_search": 200}))
    d = _run(HNSW_CFG.model_copy(update={"description": "only the comment differs"}))
    keys = [x.record["run_key"] for x in (a, b, c, d)]
    assert len(set(keys[:3])) == 3
    assert keys[3] == keys[1]  # a description is not part of the config identity
    assert b.run_id in {r["id"] for r in d.same_key_runs}
    assert a.run_id not in {r["id"] for r in d.same_key_runs}
    assert a.metrics["overall"] == b.metrics["overall"] == d.metrics["overall"]


def test_a_failing_run_is_stored_as_failed_with_its_error(
    embedded, synthetic_registered, monkeypatch
):
    calls = []

    def broken(*args, **kwargs):
        calls.append(1)
        if len(calls) == 3:
            raise RuntimeError("index vanished mid-run")
        return []

    monkeypatch.setattr(runner, "dense_search", broken)
    with ops_vec_conn(autocommit=True) as conn:
        before = {r[0] for r in conn.execute("SELECT id FROM eval_run")}
        with pytest.raises(RuntimeError, match="vanished"):
            run_retrieval_eval(conn, HNSW_CFG, "ci")
        new = [r[0] for r in conn.execute("SELECT id FROM eval_run") if r[0] not in before]
    assert len(new) == 1
    row = _row(new[0])
    assert row["status"] == "failed"
    assert row["notes"] == "RuntimeError: index vanished mid-run"
    assert row["duration_ms"] is not None and row["metrics"] == {}
    assert _results(new[0]) == []  # nothing half-written


# --- the depth cut ---------------------------------------------------------------------------


def test_mrr_and_gold_ranks_are_cut_at_the_retrieval_depth(embedded):
    """MRR@D: a gold paragraph found at rank 21..100 counts at depth 100 and must count
    0 at depth 20. Compares the per-question rows of two FTS runs."""
    deep = _run(FTS)
    shallow = _run(FTS.model_copy(update={"depth": 20}))
    assert shallow.metrics["depth"] == 20
    d_rows = {r[0]: r for r in _results(deep.run_id)}
    s_rows = {r[0]: r for r in _results(shallow.run_id)}
    assert d_rows.keys() == s_rows.keys()
    moved = 0
    for qid, d in d_rows.items():
        s = s_rows[qid]
        d_first = min((r for r in d[4] if r is not None), default=None)
        assert all(r is None or r <= 20 for r in s[4])
        assert all(r is None or r <= 100 for r in d[4])
        if d_first is not None and d_first > 20:
            moved += 1
            assert s[5]["mrr"] == 0.0 and d[5]["mrr"] == pytest.approx(1 / d_first)
        else:
            assert s[5]["mrr"] == d[5]["mrr"]
        for key in ("recall@20", "hit@20", "both_hit@20", "ndcg@10"):
            assert s[5][key] == d[5][key]  # within depth 20 the two runs agree exactly
    assert moved > 0, "fixture should have gold beyond rank 20 for some question"
    assert shallow.metrics["overall"]["mrr"] < deep.metrics["overall"]["mrr"]


# --- ingest versioning vs stored runs --------------------------------------------------------


def _edited(source: Source) -> Source:
    recs = copy.deepcopy(source.records)
    recs[0]["answer"] += " (relabelled)"
    return Source(records=recs, dataset_revision=source.dataset_revision)


def test_reingest_with_changed_labels_replaces_the_corpus_and_its_runs(embedded, fixtures_dir):
    _run(FTS)  # at least one run on the current corpus
    source = load_ci_fixture(fixtures_dir)
    with ops_vec_conn(autocommit=False) as conn:
        with conn.transaction(force_rollback=True):
            old_id, old_hash = conn.execute(
                "SELECT id, corpus_hash FROM corpus WHERE subset = 'ci'"
            ).fetchone()
            n_runs = conn.execute(
                "SELECT count(*) FROM eval_run WHERE corpus_id = %s", (old_id,)
            ).fetchone()[0]
            report = ingest(conn, _edited(source), "ci")
            assert report["skipped"] is None and report["deleted_runs"] == n_runs > 0
            assert report["corpus_hash"] != old_hash and report["corpus_id"] != old_id
            for table in ("eval_run", "embedding_set"):
                left = conn.execute(
                    f"SELECT count(*) FROM {table} WHERE corpus_id = %s",
                    (old_id,),
                ).fetchone()[0]
                assert left == 0, table
            n_vec = conn.execute("SELECT count(*) FROM chunk_embedding").fetchone()[0]
            assert n_vec == 0  # the vectors went with the chunks they describe
            # the edited corpus is now the current one: re-ingesting it is a no-op
            again = ingest(conn, _edited(source), "ci")
            assert again["skipped"] == "same corpus_hash, already ready"


def test_a_corpus_left_loading_is_reloaded_even_with_the_same_hash(embedded, fixtures_dir):
    with connect("ops", autocommit=False) as conn:
        with conn.transaction(force_rollback=True):
            old_id = conn.execute(
                "UPDATE corpus SET status = 'loading' WHERE subset = 'ci' RETURNING id"
            ).fetchone()[0]
            report = ingest(conn, load_ci_fixture(fixtures_dir), "ci")
            assert report["skipped"] is None and report["corpus_id"] != old_id
            status = conn.execute(
                "SELECT status FROM corpus WHERE id = %s", (report["corpus_id"],)
            ).fetchone()[0]
            assert status == "ready"


class FakeCounter:
    def __init__(self):
        self.revisions = {"bge": "x", "granite": "x", "gen": "x"}

    def count(self, texts):
        n = [len(t.split()) for t in texts]
        return TokenCounts(bge=n, granite=n, gen=n)


def test_missing_token_counts_trigger_one_reload_then_ingest_is_idempotent(embedded, fixtures_dir):
    """The ci corpus is loaded without token counts. Asking for them reloads once (same
    hash); asking again is a no-op."""
    source = load_ci_fixture(fixtures_dir)
    with connect("ops", autocommit=False) as conn:
        with conn.transaction(force_rollback=True):
            first = ingest(conn, source, "ci", FakeCounter())
            assert first["skipped"] is None
            missing = conn.execute(
                "SELECT count(*) FROM chunk WHERE corpus_id = %s AND "
                "(n_tokens_gen IS NULL OR n_tokens_embedder IS NULL)",
                (first["corpus_id"],),
            ).fetchone()[0]
            assert missing == 0
            second = ingest(conn, source, "ci", FakeCounter())
            assert second["skipped"] == "same corpus_hash, already ready"
            assert second["corpus_hash"] == first["corpus_hash"]
            assert ingest(conn, source, "ci")["skipped"] == "same corpus_hash, already ready"


def test_a_question_that_lost_all_gold_is_still_counted(embedded, fixtures_dir):
    source = load_ci_fixture(fixtures_dir)
    recs = copy.deepcopy(source.records)
    recs[0]["supporting_facts"]["sent_id"] = [999] * len(recs[0]["supporting_facts"]["sent_id"])
    with ops_vec_conn(autocommit=False) as conn:
        with conn.transaction(force_rollback=True):
            report = ingest(conn, Source(recs, source.dataset_revision), "ci")
            if (report["n_questions"], report["n_gold_links"]) != (100, 198):
                pytest.fail(f"unexpected ingest report: {report}")
            out = run_retrieval_eval(conn, FTS, "ci")
            assert out.record["n_questions"] == 100
            assert out.metrics["overall"]["n"] == 100
            assert out.metrics["n_questions_without_gold"] == 1


def test_a_question_without_gold_fails_a_real_subset(embedded, fixtures_dir):
    """Outside the ci fixture a question that lost its gold means the data is broken:
    the run is refused instead of scoring it 0 silently."""
    source = load_ci_fixture(fixtures_dir)
    recs = copy.deepcopy(source.records)
    recs[0]["supporting_facts"]["sent_id"] = [999] * len(recs[0]["supporting_facts"]["sent_id"])
    with ops_vec_conn(autocommit=False) as conn:
        with conn.transaction(force_rollback=True):
            # the 100 ci records loaded under the dev2000 name (2000 > 100: all of them)
            ingest(conn, Source(recs, source.dataset_revision), "dev2000")
            with pytest.raises(EvalSetupError, match="1 questions of dev2000 have no gold"):
                run_retrieval_eval(conn, FTS, "dev2000")


def test_an_interrupted_run_is_marked_failed_not_left_running(embedded, monkeypatch):
    """KeyboardInterrupt is a BaseException: the run must still be closed as failed."""

    def interrupted(*args, **kwargs):
        raise KeyboardInterrupt

    monkeypatch.setattr(runner, "fts_search", interrupted)
    with ops_vec_conn(autocommit=True) as conn:
        before = {r[0] for r in conn.execute("SELECT id FROM eval_run").fetchall()}
        with pytest.raises(KeyboardInterrupt):
            run_retrieval_eval(conn, FTS, "ci")
        rows = conn.execute(
            "SELECT id, status, notes FROM eval_run WHERE NOT (id = ANY(%s))", (list(before),)
        ).fetchall()
    assert len(rows) == 1
    assert rows[0][1] == "failed" and rows[0][2].startswith("KeyboardInterrupt")


def test_summary_ignores_unfinished_runs_and_says_so(embedded):
    from rag_eval_ml.eval.report import summary_md

    with ops_vec_conn(autocommit=False) as conn:
        with conn.transaction(force_rollback=True):
            corpus_id = conn.execute("SELECT id FROM corpus WHERE subset = 'ci'").fetchone()[0]
            conn.execute(
                "INSERT INTO eval_run (kind, config_name, config, config_hash, corpus_id, "
                "corpus_hash, corpus_size, subset, n_questions, code_version, search_mode, "
                "run_key, live_available, status) VALUES ('retrieval', 'stale-config', '{}', "
                "'h', %s, 'c', 1, 'ci', 1, 'x', 'fts', 'k', true, 'running')",
                (corpus_id,),
            )
            text = summary_md(conn, "ci")
    assert "stale-config" not in text
    assert "still marked `running`" in text
