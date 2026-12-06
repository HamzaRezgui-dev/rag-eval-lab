"""M3: ml-serve serves an explicitly chosen corpus, with two corpora loaded.

A second, committed corpus (the ci fixture ingested again as subset `full`, so the same
paragraphs get other chunk ids) lives for this module only and is deleted at the end.
Before M3 the newest corpus (max(corpus.id)) silently took over every search.

Dense and hybrid run live here with the synthetic embedder and live configs pointing at
it (the real bge model is covered by the cli/model tests and the measured runs).
"""

from __future__ import annotations

import os
import time
from dataclasses import replace

import psycopg
import pytest
from fastapi.testclient import TestClient
from psycopg.conninfo import make_conninfo

from rag_eval_ml.api.app import create_app
from rag_eval_ml.config import Settings
from rag_eval_ml.eval.config import RetrievalConfig
from rag_eval_ml.eval.runner import retrieve_one
from rag_eval_ml.ingest import ingest, load_ci_fixture
from rag_eval_ml.retrieval.corpus import (
    CorpusUnavailableError,
    check_dense_ready,
    resolve_corpus,
)
from rag_eval_ml.retrieval.pg import LiveConfigs, PgRetriever, open_pool

from .conftest import connect
from .synthetic import SYNTH, SyntheticEmbedder, ops_vec_conn

KNOWN_QID = "5adde3a45542997545bbbdc2"
KNOWN_QUESTION = "Are both Delmer Daves and Jean-Pierre Jeunet film directors?"


@pytest.fixture(scope="module")
def two_corpora(embedded, fixtures_dir):
    with connect("ops", autocommit=False) as conn:
        report = ingest(conn, load_ci_fixture(fixtures_dir), "full")
    second = report["corpus_id"]
    try:
        yield {"ci": embedded["corpus_id"], "full": second}
    finally:
        with connect("ops") as conn:
            conn.execute("DELETE FROM corpus WHERE id = %s", (second,))


def corpus_of(conn, chunk_ids) -> set[int]:
    rows = conn.execute("SELECT DISTINCT corpus_id FROM chunk WHERE id = ANY(%s)", (chunk_ids,))
    return {r[0] for r in rows.fetchall()}


# --- resolution rules ----------------------------------------------------------------------


def test_the_configured_subset_is_served_and_unknown_ones_fail(two_corpora, ml_conn):
    assert resolve_corpus(ml_conn, "ci").id == two_corpora["ci"]
    assert resolve_corpus(ml_conn, "full").id == two_corpora["full"]
    with pytest.raises(CorpusUnavailableError) as err:
        resolve_corpus(ml_conn, "dev2000")
    assert err.value.reason == "none"


def test_two_ready_corpora_without_a_configured_subset_is_an_error_not_a_guess(
    two_corpora, ml_conn
):
    with pytest.raises(CorpusUnavailableError) as err:
        resolve_corpus(ml_conn, None)
    assert err.value.reason == "ambiguous"
    assert "['ci', 'full']" in str(err.value)


def test_a_loading_corpus_is_never_served(two_corpora):
    with connect("ops", autocommit=False) as conn:
        try:
            conn.execute(
                "UPDATE corpus SET status = 'loading' WHERE id = %s", (two_corpora["full"],)
            )
            assert resolve_corpus(conn, None).id == two_corpora["ci"]  # the only ready one
            with pytest.raises(CorpusUnavailableError):
                resolve_corpus(conn, "full")
        finally:
            conn.rollback()


def test_dense_needs_ready_vectors_and_an_index_of_one_corpus(two_corpora):
    with ops_vec_conn() as conn:
        try:
            ci = resolve_corpus(conn, "ci")
            full = resolve_corpus(conn, "full")
            check_dense_ready(conn, ci, SYNTH.id)  # the session's synthetic set
            with pytest.raises(CorpusUnavailableError) as err:
                check_dense_ready(conn, full, SYNTH.id)
            assert err.value.reason == "no_vectors"
            # A second set of the same embedder: the partial HNSW index would hold two
            # corpora, so live dense refuses rather than return a shrunken list.
            conn.execute(
                "INSERT INTO embedding_set (corpus_id, embedder_id, preprocessing_version, "
                "status) VALUES (%s, %s, 'x', 'ready')",
                (full.id, SYNTH.id),
            )
            with pytest.raises(CorpusUnavailableError) as err:
                check_dense_ready(conn, ci, SYNTH.id)
            assert err.value.reason == "shared_index"
        finally:
            conn.rollback()


# --- through the HTTP endpoint, fts / dense / hybrid ----------------------------------------


def live_configs() -> LiveConfigs:
    dense = RetrievalConfig(
        name="dense:synthetic",
        retriever="dense",
        embedder="synthetic",
        search_mode="hnsw",
        ef_search=200,
    )
    hybrid = RetrievalConfig(
        name="hybrid",
        retriever="hybrid",
        embedder="synthetic",
        search_mode="hnsw",
        ef_search=200,
        rrf_k=60,
        candidates=50,
    )
    return LiveConfigs(
        fts=RetrievalConfig(name="fts", retriever="fts", search_mode="fts"),
        dense=dense,
        hybrid=hybrid,
    )


@pytest.fixture(scope="module")
def pool():
    settings = Settings.from_env()
    conninfo = make_conninfo("", user="ml_ro", password=os.environ["ML_RO_PASSWORD"])
    p = open_pool(settings, conninfo, application_name="ml-serve-corpus-test")
    p.wait(timeout=10)
    yield p
    p.close()


def app_client(pool, subset):
    settings = replace(Settings.from_env(), serve_subset=subset)
    retriever = PgRetriever(pool, settings, live=live_configs())
    app = create_app(settings, retriever, embedder_loader=SyntheticEmbedder)
    c = TestClient(app)
    c.__enter__()
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline and "model_loading" in c.get("/health").json().get(
        "problems", []
    ):
        time.sleep(0.02)
    return c


@pytest.fixture
def client_for(pool, synthetic_registered):
    opened = []

    def make(subset):
        c = app_client(pool, subset)
        opened.append(c)
        return c

    yield make
    for c in opened:
        c.__exit__(None, None, None)


@pytest.mark.parametrize("config", ["fts", "dense", "hybrid"])
def test_each_live_config_returns_only_the_served_corpus(two_corpora, client_for, ml_conn, config):
    c = client_for("ci")
    r = c.post(
        "/retrieve",
        json={"query": KNOWN_QUESTION, "config": config, "k": 10, "questionId": KNOWN_QID},
    )
    assert r.status_code == 200, r.text
    results = r.json()["results"]
    assert len(results) == 10
    assert corpus_of(ml_conn, [x["chunkId"] for x in results]) == {two_corpora["ci"]}
    gold = [x for x in results if x["gold"]["isGold"]]
    assert "Jean-Pierre Jeunet" in [x["title"] for x in gold]
    assert c.get("/health").json()["corpus"] == "ci"


def test_fts_on_the_other_corpus_returns_its_own_chunk_ids(two_corpora, client_for, ml_conn):
    a = client_for("ci").post("/retrieve", json={"query": KNOWN_QUESTION, "config": "fts"})
    b = client_for("full").post("/retrieve", json={"query": KNOWN_QUESTION, "config": "fts"})
    ids_a = [x["chunkId"] for x in a.json()["results"]]
    ids_b = [x["chunkId"] for x in b.json()["results"]]
    assert corpus_of(ml_conn, ids_b) == {two_corpora["full"]}
    assert not set(ids_a) & set(ids_b)  # same paragraphs, other corpus, other ids
    titles = [x["title"] for x in a.json()["results"]]
    assert titles == [x["title"] for x in b.json()["results"]]  # same ranking by content


@pytest.mark.parametrize("config", ["dense", "hybrid"])
def test_dense_on_a_corpus_without_vectors_is_a_non_retryable_422(two_corpora, client_for, config):
    """No vector set for the served corpus: waiting cannot fix it, so no 503/Retry-After
    (backend-dev found the endless retry), and /health says why."""
    c = client_for("full")
    r = c.post("/retrieve", json={"query": KNOWN_QUESTION, "config": config})
    assert r.status_code == 422 and r.json()["code"] == "config_unavailable"
    assert "retry-after" not in r.headers
    h = c.get("/health")
    assert h.status_code == 503 and h.json()["status"] == "degraded"
    states = {k: v["state"] for k, v in h.json()["configs"].items()}
    assert states == {"fts": "ready", "dense": "no_vectors", "hybrid": "no_vectors"}
    assert h.json()["problems"] == ["dense_no_vectors", "hybrid_no_vectors"]


def test_the_served_corpus_with_vectors_and_index_is_ready_everywhere(two_corpora, client_for):
    body = client_for("ci").get("/health").json()
    assert body["status"] == "ok"
    assert {k: v["state"] for k, v in body["configs"].items()} == {
        "fts": "ready",
        "dense": "ready",
        "hybrid": "ready",
    }


def test_a_missing_index_and_vectors_in_progress_are_told_apart(two_corpora):
    with ops_vec_conn() as conn:
        try:
            ci = resolve_corpus(conn, "ci")
            conn.execute("SELECT drop_embedding_index(%s)", (SYNTH.id,))  # rolled back below
            with pytest.raises(CorpusUnavailableError) as err:
                check_dense_ready(conn, ci, SYNTH.id)
            assert err.value.reason == "no_index" and err.value.permanent
            check_dense_ready(conn, ci, SYNTH.id, needs_index=False)  # exact mode is fine
            conn.execute(
                "UPDATE embedding_set SET status = 'indexing' WHERE corpus_id = %s "
                "AND embedder_id = %s",
                (ci.id, SYNTH.id),
            )
            with pytest.raises(CorpusUnavailableError) as err:
                check_dense_ready(conn, ci, SYNTH.id)
            assert err.value.reason == "embedding" and not err.value.permanent
        finally:
            conn.rollback()
    with connect("ml_ro") as conn:  # the index is back after the rollback
        check_dense_ready(conn, resolve_corpus(conn, "ci"), SYNTH.id)


@pytest.mark.parametrize("config", ["fts", "dense", "hybrid"])
def test_ambiguous_corpora_make_every_config_and_health_not_ready(two_corpora, client_for, config):
    c = client_for(None)
    r = c.post("/retrieve", json={"query": KNOWN_QUESTION, "config": config})
    assert r.status_code == 503 and r.json()["code"] == "not_ready"
    h = c.get("/health")
    assert h.status_code == 503 and h.json()["problems"] == ["corpus_ambiguous"]


# --- served = evaluated (ADR-001) ----------------------------------------------------------


@pytest.mark.parametrize("config", ["dense", "hybrid"])
def test_live_results_equal_the_eval_code_path_for_every_ci_question(
    two_corpora, client_for, config
):
    """Live embeds the query; the eval reads the vector stored at embed time. With the
    same (deterministic) embedder both must rank identically, question by question."""
    live = live_configs()
    cfg = live.dense if config == "dense" else live.hybrid
    c = client_for("ci")
    with ops_vec_conn(autocommit=True) as conn:
        questions = conn.execute(
            "SELECT q.id, q.text, qe.embedding FROM question q JOIN question_embedding qe "
            "ON qe.question_id = q.id AND qe.embedder_id = %s WHERE q.corpus_id = %s "
            "AND length(q.text) <= 300 ORDER BY q.id",
            (SYNTH.id, two_corpora["ci"]),
        ).fetchall()
        assert len(questions) > 90
        from rag_eval_ml.embedders.base import as_array

        for _, text, vec in questions:
            ranked, _ = retrieve_one(conn, cfg, SYNTH, two_corpora["ci"], text, as_array(vec))
            r = c.post("/retrieve", json={"query": text, "config": config, "k": 20})
            assert [x["chunkId"] for x in r.json()["results"]] == [d for d, _ in ranked[:20]]


def test_ml_ro_cannot_change_which_corpus_is_served(two_corpora):
    with connect("ml_ro") as conn, pytest.raises(psycopg.errors.InsufficientPrivilege):
        conn.execute("UPDATE corpus SET status = 'loading'")
