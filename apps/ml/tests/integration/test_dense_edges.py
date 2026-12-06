"""Dense search against a brute-force oracle, ef_search handling, and embedder isolation.

Uses the shared synthetic `embedded` set. Tests that add a second embedder do it inside
one ops transaction and roll it back.
"""

from __future__ import annotations

import numpy as np
import psycopg
import pytest

from rag_eval_ml.embedders.base import as_array, l2_normalize
from rag_eval_ml.eval.config import RetrievalConfig
from rag_eval_ml.eval.runner import EvalSetupError, run_retrieval_eval
from rag_eval_ml.retrieval.dense import EXACT_SQL, HNSW_SQL, SET_EF_SQL, dense_search

from .synthetic import SYNTH, hnsw_index_name, ops_vec_conn

QID = "5adde3a45542997545bbbdc2"
OTHER = "synthetic-other-384"
TOL = 1e-5  # pgvector computes the distance in float; numpy here in float64


def _qvec(conn, corpus_id, external_id=QID, embedder_id=SYNTH.id):
    return as_array(
        conn.execute(
            "SELECT qe.embedding FROM question_embedding qe JOIN question q "
            "ON q.id = qe.question_id WHERE q.corpus_id = %s AND q.external_id = %s "
            "AND qe.embedder_id = %s",
            (corpus_id, external_id, embedder_id),
        ).fetchone()[0]
    )


def _all_vectors(conn, corpus_id, embedder_id=SYNTH.id):
    rows = conn.execute(
        "SELECT ce.chunk_id, ce.embedding FROM chunk_embedding ce JOIN chunk c "
        "ON c.id = ce.chunk_id WHERE c.corpus_id = %s AND ce.embedder_id = %s",
        (corpus_id, embedder_id),
    ).fetchall()
    return [int(r[0]) for r in rows], np.vstack([as_array(r[1]) for r in rows]).astype(np.float64)


def _oracle(ids, mat, q):
    """Cosine similarity of every vector, ranked by (score desc, id asc)."""
    q = q.astype(np.float64)
    scores = mat @ q / (np.linalg.norm(mat, axis=1) * np.linalg.norm(q))
    return sorted(zip(ids, scores, strict=True), key=lambda x: (-x[1], x[0]))


# --- exact mode -------------------------------------------------------------------------


def test_exact_search_matches_a_brute_force_oracle(embedded):
    cid = embedded["corpus_id"]
    with ops_vec_conn(autocommit=True) as conn:
        q = _qvec(conn, cid)
        ids, mat = _all_vectors(conn, cid)
        hits = dense_search(conn, SYNTH.id, q, 100, cid)
    oracle = _oracle(ids, mat, q)
    expected = dict(oracle)
    assert len(hits) == 100
    for h in hits:
        assert h.score == pytest.approx(expected[h.chunk_id], abs=TOL)
    # Nothing left out scores higher than the last hit (beyond float noise).
    returned = {h.chunk_id for h in hits}
    best_left_out = max(s for c, s in oracle if c not in returned)
    assert best_left_out <= hits[-1].score + TOL
    # Same top 100 as the oracle unless two scores at the cut are within float noise.
    top = [c for c, _ in oracle[:100]]
    if oracle[99][1] - oracle[100][1] > TOL:
        assert set(top) == returned


def test_exact_search_returns_every_vector_when_k_exceeds_the_corpus(embedded):
    """An HNSW scan returns at most hnsw.ef_search rows (40 by default); exact mode must
    not be capped, whatever the planner prefers."""
    cid = embedded["corpus_id"]
    with ops_vec_conn(autocommit=True) as conn:
        n = conn.execute(
            "SELECT count(*) FROM chunk_embedding ce JOIN chunk c ON c.id = ce.chunk_id "
            "WHERE c.corpus_id = %s AND ce.embedder_id = %s",
            (cid, SYNTH.id),
        ).fetchone()[0]
        hits = dense_search(conn, SYNTH.id, _qvec(conn, cid), n + 50, cid)
    assert len(hits) == n > 900
    assert len({h.chunk_id for h in hits}) == n


def test_exact_plan_avoids_the_hnsw_index_even_when_scans_are_discouraged(embedded):
    """With seq scans disabled the planner reaches for any index it can. The exact query
    must still not be served by HNSW (a MATERIALIZED CTE, lessons.md)."""
    cid = embedded["corpus_id"]
    with ops_vec_conn(autocommit=False) as conn:
        try:
            conn.execute("SET LOCAL enable_seqscan = off")
            conn.execute("SET LOCAL enable_sort = off")
            params = {"q": _qvec(conn, cid), "embedder": SYNTH.id, "corpus_id": cid, "k": 10}
            plan = "\n".join(
                r[0] for r in conn.execute("EXPLAIN " + EXACT_SQL, params, prepare=False)
            )
        finally:
            conn.rollback()
    assert "hnsw" not in plan.lower(), plan


# --- hnsw mode: ef_search ----------------------------------------------------------------


def test_ef_search_is_applied_to_the_index_scan(embedded):
    """k = 100 needs ef_search >= 100: with the default 40 the scan would stop at 40
    rows. Getting 100 back proves the setting reached the query."""
    cid = embedded["corpus_id"]
    with ops_vec_conn(autocommit=True) as conn:
        q = _qvec(conn, cid)
        hits = dense_search(conn, SYNTH.id, q, 100, cid, mode="hnsw", ef_search=100)
        # control: the same query at the default ef_search really is capped
        with conn.transaction():
            rows = conn.execute(
                "SELECT ce.chunk_id FROM chunk_embedding ce WHERE ce.embedder_id = %s "
                "ORDER BY ce.embedding <=> %s::vector LIMIT 100",
                (SYNTH.id, q),
                prepare=False,
            ).fetchall()
    assert len(hits) == 100
    assert len(rows) == 40


@pytest.mark.parametrize("autocommit", [True, False])
def test_ef_search_does_not_leak_into_the_session(embedded, autocommit):
    """set_config(..., is_local) ends with the transaction: a pooled connection must not
    keep a previous request's ef_search."""
    cid = embedded["corpus_id"]
    with ops_vec_conn(autocommit=autocommit) as conn:
        dense_search(conn, SYNTH.id, _qvec(conn, cid), 10, cid, mode="hnsw", ef_search=321)
        if not autocommit:
            conn.commit()
        assert conn.execute("SHOW hnsw.ef_search").fetchone()[0] == "40"


@pytest.mark.parametrize(("k", "ef"), [(41, 40), (100, 99), (10, None)])
def test_hnsw_refuses_a_depth_above_ef_search(embedded, k, ef):
    cid = embedded["corpus_id"]
    with ops_vec_conn(autocommit=True) as conn:
        q = _qvec(conn, cid)
        with pytest.raises(ValueError, match="ef_search"):
            dense_search(conn, SYNTH.id, q, k, cid, mode="hnsw", ef_search=ef)
        with pytest.raises(ValueError, match="mode"):
            dense_search(conn, SYNTH.id, q, k, cid, mode="ivfflat")


def test_hnsw_at_ef_equal_to_depth_returns_the_full_depth(embedded):
    cid = embedded["corpus_id"]
    with ops_vec_conn(autocommit=True) as conn:
        hits = dense_search(conn, SYNTH.id, _qvec(conn, cid), 50, cid, mode="hnsw", ef_search=50)
    assert len(hits) == 50
    scores = [h.score for h in hits]
    assert scores == sorted(scores, reverse=True)


# --- embedder isolation (partial index predicate) ------------------------------------------


def _add_other_embedder(conn, cid, q):
    """Second embedder whose vectors all sit next to the query: if its rows leaked into a
    SYNTH search they would take the whole top of the ranking with scores near 1."""
    conn.execute(
        "INSERT INTO embedder (id, hf_repo, hf_revision, dims, query_prefix, doc_prefix, "
        "normalize, max_tokens, pooling, runtime, artifact, artifact_sha256) VALUES "
        "(%s, 'test/other', %s, 384, '', '', true, 512, 'none', 'synthetic', 'synthetic', %s)",
        (OTHER, "0" * 40, "0" * 64),
    )
    ids = [r[0] for r in conn.execute("SELECT id FROM chunk WHERE corpus_id = %s", (cid,))]
    rng = np.random.default_rng(0)
    vecs = l2_normalize(
        q[None, :] + 0.002 * rng.standard_normal((len(ids), 384)).astype(np.float32)
    )
    with conn.cursor().copy(
        "COPY chunk_embedding (chunk_id, embedder_id, embedding) FROM STDIN (FORMAT BINARY)"
    ) as copy:
        copy.set_types(["int8", "text", "vector"])
        for cid_, v in zip(ids, vecs, strict=True):
            copy.write_row((cid_, OTHER, v))
    conn.execute("SELECT build_embedding_index(%s, 16, 64)", (OTHER,))


@pytest.mark.parametrize("mode", ["exact", "hnsw"])
def test_a_second_embedder_never_leaks_into_results(embedded, mode):
    cid = embedded["corpus_id"]
    kw = {"mode": mode, "ef_search": 100 if mode == "hnsw" else None}
    with ops_vec_conn(autocommit=False) as conn:
        try:
            q = _qvec(conn, cid)
            before = dense_search(conn, SYNTH.id, q, 50, cid, **kw)
            _add_other_embedder(conn, cid, q)
            after = dense_search(conn, SYNTH.id, q, 50, cid, **kw)
            other = dense_search(conn, OTHER, q, 50, cid, **kw)
        finally:
            conn.rollback()
    assert after == before
    assert len({h.chunk_id for h in after}) == 50
    assert max(h.score for h in after) < 0.99 < min(h.score for h in other)


def test_each_hnsw_query_uses_its_own_partial_index(embedded):
    from rag_eval_ml.retrieval.dense import HNSW_SQL

    cid = embedded["corpus_id"]
    with ops_vec_conn(autocommit=False) as conn:
        try:
            q = _qvec(conn, cid)
            _add_other_embedder(conn, cid, q)
            conn.execute("SELECT set_config('hnsw.ef_search', '100', true)")
            plans = {}
            for emb in (SYNTH.id, OTHER):
                params = {"q": q, "embedder": emb, "corpus_id": cid, "k": 10}
                plans[emb] = "\n".join(
                    r[0] for r in conn.execute("EXPLAIN " + HNSW_SQL, params, prepare=False)
                )
        finally:
            conn.rollback()
    assert hnsw_index_name(SYNTH.id) in plans[SYNTH.id]
    assert "synthetic_other_384" not in plans[SYNTH.id]
    assert hnsw_index_name(OTHER) in plans[OTHER]


def test_hnsw_eval_refuses_two_corpora_on_one_embedder(embedded, synthetic_registered):
    """The partial index is per embedder and the corpus filter runs after the index scan,
    so a second corpus would eat into the top k: the runner must refuse, not degrade."""
    cfg = RetrievalConfig(
        name="dense:synthetic",
        retriever="dense",
        embedder="synthetic",
        search_mode="hnsw",
        ef_search=100,
    )
    with ops_vec_conn(autocommit=False) as conn:
        try:
            other = conn.execute(
                "INSERT INTO corpus (name, adapter, source_url, license_spdx, attribution, "
                "dataset_revision, subset) VALUES ('other', 'x', 'x', 'x', 'x', 'x', 'x') "
                "RETURNING id"
            ).fetchone()[0]
            conn.execute(
                "INSERT INTO embedding_set (corpus_id, embedder_id, preprocessing_version, "
                "status) VALUES (%s, %s, 'x', 'ready')",
                (other, SYNTH.id),
            )
            n_runs = conn.execute("SELECT count(*) FROM eval_run").fetchone()[0]
            with pytest.raises(EvalSetupError, match="one corpus per embedder"):
                run_retrieval_eval(conn, cfg, "ci")
            # refused before a run row was written
            assert conn.execute("SELECT count(*) FROM eval_run").fetchone()[0] == n_runs
        finally:
            conn.rollback()


def test_dense_search_rejects_wrong_dimensions(embedded):
    cid = embedded["corpus_id"]
    with ops_vec_conn(autocommit=True) as conn, pytest.raises(psycopg.errors.DataException):
        dense_search(conn, SYNTH.id, np.ones(128, dtype=np.float32), 10, cid)


def test_hnsw_mode_keeps_the_index_when_the_planner_prefers_a_scan(embedded):
    """Regression (M2 re-review): after an ANALYZE, the planner chose a seq scan + top-N
    sort over the HNSW index on the 992-row ci table, so an "hnsw" run was silently
    exact. Here index access is made to look expensive in the session (ops cannot
    ANALYZE a table it does not own); with only ef_search set the plan drops the index,
    with dense_search's settings it keeps it."""
    cid = embedded["corpus_id"]
    with ops_vec_conn(autocommit=False) as conn:
        try:
            q = _qvec(conn, cid)
            params = {"q": q, "embedder": SYNTH.id, "corpus_id": cid, "k": 100}
            conn.execute("SET LOCAL random_page_cost = 100000")
            conn.execute("SET LOCAL cpu_index_tuple_cost = 1000")
            conn.execute("SELECT set_config('hnsw.ef_search', '100', true)")
            ef_only = "\n".join(r[0] for r in conn.execute("EXPLAIN " + HNSW_SQL, params))
            conn.execute(SET_EF_SQL, {"ef": 100})
            forced = "\n".join(r[0] for r in conn.execute("EXPLAIN " + HNSW_SQL, params))
        finally:
            conn.rollback()
    assert hnsw_index_name(SYNTH.id) not in ef_only  # the failure mode is real
    assert hnsw_index_name(SYNTH.id) in forced
