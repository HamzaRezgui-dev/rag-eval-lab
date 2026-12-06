"""Embedding pipeline against Postgres: batch bounds as the embedder sees them, resume
after a crash (same and changed batch settings), recovery from a failed index build,
and query vectors computed one at a time.

Each scenario uses its own synthetic embedder id (same vectors as `synthetic-bow-384`),
removed again at the end, so the shared set is untouched.
"""

from __future__ import annotations

import psycopg
import pytest

from rag_eval_ml.embed import embed_corpus

from .synthetic import (
    SyntheticEmbedder,
    ci_corpus_id,
    drop_embedder,
    hnsw_index_name,
    ops_vec_conn,
    synth_spec,
)

MAX_TOKENS = 100  # truncation point of the test embedders (most ci paragraphs are longer)
SPEC_A = synth_spec("synthetic-resume-a", max_tokens=MAX_TOKENS)
SPEC_B = synth_spec("synthetic-resume-b", max_tokens=MAX_TOKENS)


@pytest.fixture(scope="module")
def conn(embedded):
    with ops_vec_conn() as c:
        for spec in (SPEC_A, SPEC_B):
            drop_embedder(c, spec.id)
        yield c
        for spec in (SPEC_A, SPEC_B):
            drop_embedder(c, spec.id)


def _counts(conn, corpus_id):
    row = conn.execute(
        "SELECT (SELECT count(*) FROM chunk WHERE corpus_id = %(c)s), "
        "(SELECT count(*) FROM question WHERE corpus_id = %(c)s)",
        {"c": corpus_id},
    ).fetchone()
    conn.commit()
    return row


def _set(conn, spec):
    row = conn.execute(
        "SELECT status, n_vectors, embeddings_hash FROM embedding_set WHERE embedder_id = %s",
        (spec.id,),
    ).fetchone()
    conn.commit()
    return row


def _n_vectors(conn, spec):
    n = conn.execute(
        "SELECT count(*) FROM chunk_embedding WHERE embedder_id = %s", (spec.id,)
    ).fetchone()[0]
    conn.commit()
    return n


def _check_batches(emb, batch_size, budget):
    """Every batch the model saw: at most batch_size texts, and padded tokens (count x
    longest, after truncation) within the budget unless it is a single text. Texts come
    in (length, chunk id) order, so lengths never decrease across batches."""
    lengths = []
    over_unclamped = 0
    for batch in emb.doc_batches:
        raw = emb.count_tokens(batch)
        eff = [min(n, MAX_TOKENS) for n in raw]
        assert len(batch) <= batch_size
        assert len(batch) == 1 or len(batch) * max(eff) <= budget, (len(batch), max(eff))
        over_unclamped += len(batch) * max(raw) > budget
        lengths += eff
    assert lengths == sorted(lengths)
    return over_unclamped


def test_resume_with_the_same_settings_recomputes_only_unfinished_batches(conn, embedded):
    corpus_id = ci_corpus_id(conn)
    n_chunks, n_questions = _counts(conn, corpus_id)

    crashed = SyntheticEmbedder(fail_after_batches=7, spec=SPEC_A)
    with pytest.raises(RuntimeError, match="simulated crash"):
        embed_corpus(conn, corpus_id, crashed, batch_size=64, max_batch_tokens=600)
    conn.rollback()
    partial = _n_vectors(conn, SPEC_A)
    assert len(crashed.doc_batches) == 7
    assert partial == sum(len(b) for b in crashed.doc_batches)  # whole batches only
    assert _set(conn, SPEC_A)[0] == "embedding"

    resumed = SyntheticEmbedder(spec=SPEC_A)
    info = embed_corpus(conn, corpus_id, resumed, batch_size=64, max_batch_tokens=600)

    # Same composition: no finished batch, and so no finished chunk, is embedded again.
    assert sum(len(b) for b in resumed.doc_batches) == n_chunks - partial
    assert info["embed_info"]["new_document_vectors"] == n_chunks - partial
    assert info["status"] == "ready" and info["n_vectors"] == n_chunks
    # The padded-token cap held in both runs, and truncation was taken into account
    # (some batches are only within budget because texts are cut at MAX_TOKENS).
    over = _check_batches(crashed, 64, 600) + _check_batches(resumed, 64, 600)
    assert over > 0
    # Questions: one text per call, like a live query; each question exactly once.
    assert [len(b) for b in resumed.query_batches] == [1] * n_questions
    # Same vectors and uids as the clean synthetic run: the hash does not depend on
    # the crash, the batching or the embedder id.
    assert info["embeddings_hash"] == embedded["info"]["embeddings_hash"]
    assert info["question_embeddings_hash"] == embedded["info"]["question_embeddings_hash"]

    # `ready` means done: other batch settings and a bad m change nothing.
    again = SyntheticEmbedder(spec=SPEC_A)
    before = _set(conn, SPEC_A)
    skipped = embed_corpus(conn, corpus_id, again, batch_size=1, max_batch_tokens=1, m=2)
    assert skipped["skipped"] == "embedding set already ready"
    assert again.doc_batches == [] and again.query_batches == []
    assert _set(conn, SPEC_A) == before


def test_resume_with_other_batch_settings_and_a_failed_index_build(conn, embedded):
    corpus_id = ci_corpus_id(conn)
    n_chunks, n_questions = _counts(conn, corpus_id)

    with pytest.raises(RuntimeError, match="simulated crash"):
        embed_corpus(
            conn,
            corpus_id,
            SyntheticEmbedder(fail_after_batches=5, spec=SPEC_B),
            batch_size=64,
            max_batch_tokens=600,
        )
    conn.rollback()
    partial = _n_vectors(conn, SPEC_B)
    assert 0 < partial < n_chunks

    # Different batch settings: the finished chunks are the first `partial` in (length,
    # id) order, so a first batch of partial + 1 texts holds all of them plus one new
    # chunk. Finished rows must not be inserted twice (primary key), only the new one
    # counts, and the index build then fails on an out-of-range m.
    size = partial + 1
    budget = MAX_TOKENS * size
    second = SyntheticEmbedder(spec=SPEC_B)
    with pytest.raises(psycopg.errors.InvalidParameterValue):
        embed_corpus(conn, corpus_id, second, batch_size=size, max_batch_tokens=budget, m=2)
    conn.rollback()
    assert len(second.doc_batches[0]) == size  # the straddling batch really happened
    _check_batches(second, size, budget)
    status, n_vectors, emb_hash = _set(conn, SPEC_B)
    assert (status, n_vectors) == ("indexing", n_chunks)
    assert emb_hash == embedded["info"]["embeddings_hash"]
    new_vectors = conn.execute(
        "SELECT (embed_info->>'new_document_vectors')::int FROM embedding_set "
        "WHERE embedder_id = %s",
        (SPEC_B.id,),
    ).fetchone()[0]
    conn.commit()
    assert new_vectors == n_chunks - partial

    third = SyntheticEmbedder(spec=SPEC_B)
    info = embed_corpus(conn, corpus_id, third)
    assert third.doc_batches == [] and third.query_batches == []  # nothing recomputed
    assert info["status"] == "ready"
    assert info["embed_info"]["new_document_vectors"] == 0
    assert info["embed_info"]["new_question_vectors"] == 0
    assert info["n_question_vectors"] == n_questions
    assert info["embeddings_hash"] == emb_hash
    assert info["index_params"]["index_name"] == hnsw_index_name(SPEC_B.id)
    assert info["index_params"]["m"] == 16
