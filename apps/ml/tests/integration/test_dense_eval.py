"""M2 against a real Postgres: schema and grants, embedding pipeline (resumable, hashed),
dense search (exact vs HNSW, index use), and the eval CLI on the ci subset.

The embedder is synthetic (hashed bag of words -> fixed random vectors), so these tests
need no model files and still give a meaningful, deterministic retrieval signal. The
real models are covered by the parity test (tests/cli) and the recorded runs.
"""

from __future__ import annotations

import hashlib
import itertools
import json
import os
import re

import numpy as np
import psycopg
import pytest
from pgvector.psycopg import register_vector

from rag_eval_ml import cli
from rag_eval_ml.embed import build_hnsw, embed_corpus, vectors_hash
from rag_eval_ml.embedders.base import l2_normalize
from rag_eval_ml.embedders.registry import REGISTRY, EmbedderSpec
from rag_eval_ml.eval.config import RetrievalConfig
from rag_eval_ml.eval.runner import EvalSetupError, run_retrieval_eval
from rag_eval_ml.ingest import chunk_uid, ingest, load_ci_fixture
from rag_eval_ml.pins import PinnedFile, PinnedRepo
from rag_eval_ml.retrieval.dense import EXACT_SQL, HNSW_SQL, dense_search

from .conftest import connect

SYNTH_PINS = PinnedRepo(
    repo="test/synthetic-bow",
    repo_type="model",
    revision="0" * 40,
    license_spdx="MIT",
    files=(PinnedFile("synthetic", 1, "0" * 64),),
)
SYNTH = EmbedderSpec(
    id="synthetic-bow-384",
    alias="synthetic",
    pins=SYNTH_PINS,
    dims=384,
    query_prefix="",
    doc_prefix="",
    normalize=True,
    max_tokens=512,
    pooling="none",
    runtime="synthetic",
    artifact="synthetic",
    live_available=False,
)
_WORD = re.compile(r"[a-z0-9]+")


class SyntheticEmbedder:
    """Deterministic: each word maps to a fixed random vector; a text is their sum."""

    spec = SYNTH
    threads = 1

    def __init__(self, fail_after_batches: int | None = None):
        self.calls = 0
        self.fail_after = fail_after_batches
        self._cache: dict[str, np.ndarray] = {}

    def _word(self, w: str) -> np.ndarray:
        if w not in self._cache:
            seed = int.from_bytes(hashlib.sha256(w.encode()).digest()[:8], "little")
            self._cache[w] = np.random.default_rng(seed).standard_normal(384).astype(np.float32)
        return self._cache[w]

    def _embed(self, texts):
        out = np.zeros((len(texts), 384), dtype=np.float32)
        for i, t in enumerate(texts):
            for w in _WORD.findall(t.lower()):
                out[i] += self._word(w)
        return l2_normalize(out)

    def embed_documents(self, texts):
        self.calls += 1
        if self.fail_after is not None and self.calls > self.fail_after:
            raise RuntimeError("simulated crash")
        return self._embed(texts)

    def embed_queries(self, texts):
        return self._embed(texts)

    def count_tokens(self, texts):
        return [len(_WORD.findall(t.lower())) + 2 for t in texts]


def ops_vec_conn(autocommit: bool = False) -> psycopg.Connection:
    conn = connect("ops", autocommit=autocommit)
    register_vector(conn)
    return conn


def ci_corpus_id(conn) -> int:
    return conn.execute("SELECT id FROM corpus WHERE subset = 'ci'").fetchone()[0]


@pytest.fixture(scope="module")
def embedded(ingest_report):
    """Embed the ci corpus with the synthetic embedder, crashing once halfway."""
    with ops_vec_conn() as conn:
        corpus_id = ci_corpus_id(conn)
        conn.commit()
        with pytest.raises(RuntimeError, match="simulated crash"):
            embed_corpus(conn, corpus_id, SyntheticEmbedder(fail_after_batches=5), batch_size=64)
        conn.rollback()
        partial = conn.execute(
            "SELECT count(*) FROM chunk_embedding WHERE embedder_id = %s", (SYNTH.id,)
        ).fetchone()[0]
        conn.commit()
        info = embed_corpus(conn, corpus_id, SyntheticEmbedder(), batch_size=64)
    return {"corpus_id": corpus_id, "partial": partial, "info": info}


@pytest.fixture
def synthetic_registered(monkeypatch):
    monkeypatch.setitem(REGISTRY, "synthetic", SYNTH)


# --- schema, grants, ingest versioning --------------------------------------------------


def test_chunk_uid_in_the_database_uses_the_python_formula(ml_conn):
    rows = ml_conn.execute(
        "SELECT c.uid, d.title, d.content_hash, c.ordinal FROM chunk c "
        "JOIN document d ON d.id = c.document_id LIMIT 50"
    ).fetchall()
    assert rows
    for uid, title, content_hash, ordinal in rows:
        assert uid == chunk_uid(title, content_hash, ordinal)


def test_migration_backfill_formula_matches_python(ml_conn):
    """The SQL in the migration's UPDATE, evaluated here, equals chunk_uid()."""
    sql_uid = ml_conn.execute(
        "SELECT encode(sha256(convert_to(%s || chr(31) || %s || chr(31) || 0::text, 'UTF8')), "
        "'hex')",
        ("Jean-Pierre Jeunet", "abc"),
    ).fetchone()[0]
    assert sql_uid == chunk_uid("Jean-Pierre Jeunet", "abc", 0)


def test_ingest_records_corpus_hash_and_a_rerun_is_a_noop(ingest_report, fixtures_dir):
    with connect("ml_ro") as conn:
        h, status, cid = conn.execute(
            "SELECT corpus_hash, status, id FROM corpus WHERE subset = 'ci'"
        ).fetchone()
    assert h == ingest_report["corpus_hash"] and status == "ready"
    with connect("ops", autocommit=False) as conn:
        again = ingest(conn, load_ci_fixture(fixtures_dir), "ci")
    assert again["skipped"] == "same corpus_hash, already ready"
    assert again["corpus_id"] == cid


def test_runtime_roles_cannot_write_runs_or_build_indexes(embedded):
    for role in ("ml_ro", "api_ro"):
        with connect(role) as conn:
            with pytest.raises(psycopg.errors.InsufficientPrivilege):
                conn.execute(
                    "UPDATE eval_run SET notes = 'x'",
                )
            with pytest.raises(psycopg.errors.InsufficientPrivilege):
                conn.execute("SELECT build_embedding_index(%s, 16, 64)", (SYNTH.id,))
            with pytest.raises(psycopg.errors.InsufficientPrivilege):
                conn.execute("DELETE FROM chunk_embedding")


def test_ops_builds_indexes_only_through_the_function(embedded):
    with connect("ops") as conn:
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            conn.execute(
                "CREATE INDEX evil ON chunk_embedding USING hnsw (embedding vector_cosine_ops)"
            )
        with pytest.raises(psycopg.errors.InvalidParameterValue):
            conn.execute("SELECT build_embedding_index('no-such-embedder', 16, 64)")
        with pytest.raises(psycopg.errors.InvalidParameterValue):
            conn.execute("SELECT build_embedding_index(%s, 2, 64)", (SYNTH.id,))
        with pytest.raises(psycopg.errors.InvalidParameterValue):
            conn.execute("SELECT build_embedding_index(%s, 16, 9999)", (SYNTH.id,))
        # quoting: an id that is not registered never reaches format()
        with pytest.raises(psycopg.errors.InvalidParameterValue):
            conn.execute("SELECT drop_embedding_index('x''; DROP TABLE chunk; --')")


def test_embedder_ids_are_constrained(embedded):
    with connect("ops") as conn, pytest.raises(psycopg.errors.CheckViolation):
        conn.execute(
            "INSERT INTO embedder VALUES ('Bad Id!', 'r', %s, 384, '', '', true, 512, 'cls', "
            "'synthetic', 'a', %s, now())",
            ("0" * 40, "0" * 64),
        )


# --- embedding pipeline -------------------------------------------------------------------


def test_embedding_resumes_after_a_crash_and_completes(embedded):
    info = embedded["info"]
    with connect("ml_ro") as conn:
        n_chunks, n_questions = conn.execute(
            "SELECT (SELECT count(*) FROM chunk WHERE corpus_id = %(c)s), "
            "(SELECT count(*) FROM question WHERE corpus_id = %(c)s)",
            {"c": embedded["corpus_id"]},
        ).fetchone()
    # five whole batches survived the crash; the re-run embedded exactly the rest
    assert 0 < embedded["partial"] < n_chunks
    assert info["status"] == "ready"
    assert info["n_vectors"] == n_chunks
    assert info["n_question_vectors"] == n_questions
    assert info["embed_info"]["new_document_vectors"] == n_chunks - embedded["partial"]
    assert info["index_params"]["index_name"] == "chunk_embedding_hnsw_synthetic_bow_384"
    assert info["index_params"]["index_bytes"] > 0


def test_embeddings_hash_matches_an_independent_recomputation(embedded):
    emb = SyntheticEmbedder()
    with connect("ml_ro") as conn:
        rows = conn.execute(
            "SELECT uid, title, text FROM chunk WHERE corpus_id = %s ORDER BY uid",
            (embedded["corpus_id"],),
        ).fetchall()
    expected = vectors_hash([(uid, emb.embed_documents([f"{t}. {x}"])[0]) for uid, t, x in rows])
    assert embedded["info"]["embeddings_hash"] == expected


def test_a_second_embed_call_is_a_noop(embedded):
    with ops_vec_conn() as conn:
        again = embed_corpus(conn, embedded["corpus_id"], SyntheticEmbedder())
    assert again["skipped"] == "embedding set already ready"
    assert again["embeddings_hash"] == embedded["info"]["embeddings_hash"]


def test_registry_mismatch_is_refused(embedded):
    from dataclasses import replace

    from rag_eval_ml.embed import RegistryMismatchError

    changed = SyntheticEmbedder()
    changed.spec = replace(SYNTH, query_prefix="query: ")
    with ops_vec_conn() as conn, pytest.raises(RegistryMismatchError, match="query_prefix"):
        embed_corpus(conn, embedded["corpus_id"], changed)


# --- dense search ---------------------------------------------------------------------------


def _qvec(conn, corpus_id, external_id):
    return conn.execute(
        "SELECT qe.embedding FROM question_embedding qe JOIN question q ON q.id = qe.question_id "
        "WHERE q.corpus_id = %s AND q.external_id = %s AND qe.embedder_id = %s",
        (corpus_id, external_id, SYNTH.id),
    ).fetchone()[0]


def test_exact_search_orders_by_distance_then_id(embedded):
    with ops_vec_conn(autocommit=True) as conn:
        q = _qvec(conn, embedded["corpus_id"], "5adde3a45542997545bbbdc2")
        hits = dense_search(conn, SYNTH.id, q, 50, embedded["corpus_id"])
    assert len(hits) == 50
    for a, b in itertools.pairwise(hits):
        assert (a.score > b.score) or (a.score == b.score and a.chunk_id < b.chunk_id)


def test_hnsw_agrees_with_exact_on_the_small_corpus(embedded):
    overlaps = []
    with ops_vec_conn(autocommit=True) as conn:
        vecs = conn.execute(
            "SELECT qe.embedding FROM question_embedding qe JOIN question q "
            "ON q.id = qe.question_id WHERE q.corpus_id = %s AND qe.embedder_id = %s",
            (embedded["corpus_id"], SYNTH.id),
        ).fetchall()
        for (v,) in vecs:
            exact = [h.chunk_id for h in dense_search(conn, SYNTH.id, v, 10, embedded["corpus_id"])]
            approx = dense_search(
                conn, SYNTH.id, v, 10, embedded["corpus_id"], mode="hnsw", ef_search=100
            )
            overlaps.append(len(set(exact) & {h.chunk_id for h in approx}) / 10)
    assert np.mean(overlaps) >= 0.95


def _plan(conn, sql, params):
    with conn.transaction():
        conn.execute("SELECT set_config('hnsw.ef_search', '100', true)")
        rows = conn.execute("EXPLAIN " + sql, params, prepare=False).fetchall()
    return "\n".join(r[0] for r in rows)


def test_planner_uses_the_partial_hnsw_index_only_in_hnsw_mode(embedded):
    """ADR-006: the partial index must be used by the HNSW query, never by the exact one."""
    with ops_vec_conn(autocommit=True) as conn:
        q = _qvec(conn, embedded["corpus_id"], "5adde3a45542997545bbbdc2")
        params = {"q": q, "embedder": SYNTH.id, "corpus_id": embedded["corpus_id"], "k": 10}
        hnsw_plan = _plan(conn, HNSW_SQL, params)
        exact_plan = _plan(conn, EXACT_SQL, params)
    assert "chunk_embedding_hnsw_synthetic_bow_384" in hnsw_plan
    assert "hnsw" not in exact_plan


def test_hnsw_needs_ef_search_at_least_k(embedded):
    with ops_vec_conn(autocommit=True) as conn:
        q = _qvec(conn, embedded["corpus_id"], "5adde3a45542997545bbbdc2")
        with pytest.raises(ValueError, match="ef_search"):
            dense_search(conn, SYNTH.id, q, 50, embedded["corpus_id"], mode="hnsw", ef_search=40)


# --- eval runs -------------------------------------------------------------------------------


def _run(config, threads=None):
    with ops_vec_conn(autocommit=True) as conn:
        return run_retrieval_eval(conn, config, "ci", threads)


def test_fts_run_is_stored_with_every_versioning_field(embedded):
    cfg = RetrievalConfig(name="fts", retriever="fts", search_mode="fts")
    out = _run(cfg)
    with connect("ml_ro") as conn:
        row = conn.execute(
            "SELECT status, config_hash, code_version, corpus_hash, corpus_size, n_questions, "
            "host, model_revisions, run_key, search_mode, live_available, metrics, duration_ms "
            "FROM eval_run WHERE id = %s",
            (out.run_id,),
        ).fetchone()
        n_results = conn.execute(
            "SELECT count(*) FROM eval_result WHERE run_id = %s", (out.run_id,)
        ).fetchone()[0]
    status, chash, code, corpus_hash, size, nq, host, revs, run_key, mode, live, metrics, ms = row
    assert status == "complete" and chash == cfg.config_hash and mode == "fts" and live
    assert code and corpus_hash and size > 0 and nq == 100 and n_results == 100
    assert host["logical_cpus"] and host["postgres"] and host["pgvector"]
    assert revs["dataset"]["hotpotqa"] == "1908d6afbbead072334abe2965f91bd2709910ab"
    assert len(run_key) == 64 and ms > 0
    assert set(metrics) >= {"overall", "bridge", "comparison", "latency_ms", "ranx_check"}
    assert metrics["overall"]["n"] == 100
    assert metrics["bridge"]["n"] + metrics["comparison"]["n"] == 100


def test_stored_gold_ranks_reproduce_the_stored_metrics(embedded):
    from rag_eval_ml.eval.metrics import question_metrics

    out = _run(RetrievalConfig(name="fts", retriever="fts", search_mode="fts"))
    with connect("ml_ro") as conn:
        rows = conn.execute(
            "SELECT ranked_chunk_ids, gold_chunk_ids, gold_ranks, metrics FROM eval_result "
            "WHERE run_id = %s",
            (out.run_id,),
        ).fetchall()
    for ranked, gold_ids, gold_ranks, m in rows:
        assert len(ranked) <= 20 and len(gold_ids) == 2
        for g, r in zip(gold_ids, gold_ranks, strict=True):
            if r is not None and r <= 20:
                assert ranked[r - 1] == g
        # rebuild a ranking with gold at its stored ranks: same per-question metrics
        depth = 100
        synth = [-(i + 1) for i in range(depth)]
        for g, r in zip(gold_ids, gold_ranks, strict=True):
            if r is not None:
                synth[r - 1] = g
        assert question_metrics(synth, set(gold_ids)) == pytest.approx(m, abs=1e-12)


def test_exact_dense_rerun_is_identical_and_shares_the_run_key(embedded, synthetic_registered):
    cfg = RetrievalConfig(
        name="dense:synthetic", retriever="dense", embedder="synthetic", search_mode="exact"
    )
    a = _run(cfg)
    b = _run(cfg)
    assert a.record["run_key"] == b.record["run_key"]
    assert a.metrics["overall"] == b.metrics["overall"]
    assert a.run_id in {r["id"] for r in b.same_key_runs}
    assert (
        a.record["embeddings_hashes"][SYNTH.id]["embeddings_hash"]
        == (embedded["info"]["embeddings_hash"])
    )
    assert a.metrics["overall"]["hit@10"] > 0.3  # the synthetic embedder carries signal


def test_hnsw_run_after_an_index_rebuild_stays_close(embedded, synthetic_registered):
    cfg = RetrievalConfig(
        name="dense:synthetic",
        retriever="dense",
        embedder="synthetic",
        search_mode="hnsw",
        ef_search=100,
    )
    exact = _run(
        RetrievalConfig(
            name="dense:synthetic", retriever="dense", embedder="synthetic", search_mode="exact"
        )
    )
    first = _run(cfg)
    with ops_vec_conn() as conn:
        set_id = conn.execute(
            "SELECT id FROM embedding_set WHERE embedder_id = %s", (SYNTH.id,)
        ).fetchone()[0]
        conn.commit()
        build_hnsw(conn, set_id, SYNTH.id)
    second = _run(cfg)
    for key in ("recall@10", "mrr", "ndcg@10"):
        assert abs(first.metrics["overall"][key] - second.metrics["overall"][key]) <= 0.02
        assert abs(first.metrics["overall"][key] - exact.metrics["overall"][key]) <= 0.02


def test_a_missing_embedding_set_is_a_setup_error(embedded):
    cfg = RetrievalConfig(name="dense:bge", retriever="dense", embedder="bge", search_mode="exact")
    with pytest.raises(EvalSetupError, match="no ready embedding set"):
        _run(cfg)


def test_eval_cli_writes_a_run_and_a_markdown_report(embedded, tmp_path, monkeypatch, capsys):
    monkeypatch.setenv("PGUSER", "ops")
    monkeypatch.setenv("PGPASSWORD", os.environ["OPS_PASSWORD"])
    rc = cli.main(
        ["eval", "retrieval", "--config", "fts", "--subset", "ci", "--report-dir", str(tmp_path)]
    )
    assert rc == 0
    out = json.loads(capsys.readouterr().out)
    assert out["event"] == "eval_done" and out["config"] == "fts"
    reports = list((tmp_path / "ci" / "runs").glob("fts-*.md"))
    assert len(reports) == 1
    text = reports[0].read_text()
    assert out["run_id"] in text and "| both_hit@10 |" in text and "corpus_hash" in text
    rc = cli.main(["eval", "summary", "--subset", "ci", "--report-dir", str(tmp_path)])
    assert rc == 0
    assert "| fts | fts |" in (tmp_path / "ci" / "summary.md").read_text()


def test_db_sizes_lists_tables_and_indexes(embedded, monkeypatch, capsys):
    monkeypatch.setenv("PGUSER", "ops")
    monkeypatch.setenv("PGPASSWORD", os.environ["OPS_PASSWORD"])
    assert cli.main(["db-sizes"]) == 0
    rows = json.loads(capsys.readouterr().out)
    names = {r["relation"] for r in rows}
    assert {"chunk", "chunk_embedding", "chunk_tsv_gin"} <= names
    assert "chunk_embedding_hnsw_synthetic_bow_384" in names
