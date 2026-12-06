"""Ingest atomicity, scoping and gold integrity; or_tsquery edge cases; OR-vs-AND sentinel.

Every test that writes runs inside one ops transaction and rolls it back, so the
session-wide ingested `ci` corpus is unchanged for the other integration tests.
"""

from __future__ import annotations

import copy
import os
from collections import Counter

import psycopg
import pytest
from fastapi.testclient import TestClient
from psycopg.conninfo import make_conninfo

from rag_eval_ml.api.app import create_app
from rag_eval_ml.config import Settings
from rag_eval_ml.ingest import Source, ingest, load_ci_fixture
from rag_eval_ml.retrieval.fts import fts_search
from rag_eval_ml.retrieval.pg import PgRetriever, open_pool

from .conftest import connect

KNOWN_QID = "5adde3a45542997545bbbdc2"
KNOWN_QUESTION = "Are both Delmer Daves and Jean-Pierre Jeunet film directors?"


def snapshot(conn: psycopg.Connection) -> dict:
    """Content of the ci corpus, independent of generated ids."""
    active = "(SELECT id FROM corpus WHERE subset = 'ci')"
    chunks = Counter(
        conn.execute(
            f"SELECT title, md5(text), sentences::text FROM chunk WHERE corpus_id = {active}"
        ).fetchall()
    )
    gold = sorted(
        conn.execute(
            "SELECT q.external_id, c.title, md5(c.text), g.supporting_sent_ids "
            "FROM question q JOIN question_gold g ON g.question_id = q.id "
            f"JOIN chunk c ON c.id = g.chunk_id WHERE q.corpus_id = {active}"
        ).fetchall()
    )
    questions = sorted(
        conn.execute(
            "SELECT external_id, text, answer, qtype, level, subsets FROM question "
            f"WHERE corpus_id = {active}"
        ).fetchall()
    )
    return {"chunks": chunks, "gold": gold, "questions": questions}


# --- ingest ----------------------------------------------------------------------------


def test_reingest_reproduces_identical_content_and_gold(ingest_report, fixtures_dir):
    with connect("ml_ro") as conn:
        before = snapshot(conn)
    with connect("ops", autocommit=False) as conn:
        ingest(conn, load_ci_fixture(fixtures_dir), "ci")
    with connect("ml_ro") as conn:
        after = snapshot(conn)
    assert after == before
    assert len(after["gold"]) == 200


def test_failed_ingest_leaves_the_previous_corpus_untouched(ingest_report, fixtures_dir):
    source = load_ci_fixture(fixtures_dir)
    broken = copy.deepcopy(source.records)
    broken[-1]["question"] = "NUL\x00 in the dataset"  # Postgres rejects NUL in text
    with connect("ml_ro") as conn:
        before = snapshot(conn)
        corpus_before = conn.execute("SELECT max(id) FROM corpus").fetchone()[0]
    with connect("ops", autocommit=False) as conn, pytest.raises(psycopg.Error):
        ingest(conn, Source(records=broken, dataset_revision=source.dataset_revision), "ci")
    with connect("ml_ro") as conn:
        assert conn.execute("SELECT max(id) FROM corpus").fetchone()[0] == corpus_before
        assert snapshot(conn) == before


def test_ingest_replaces_only_its_own_subset(ingest_report, fixtures_dir):
    with connect("ops", autocommit=False) as conn:
        try:
            other = conn.execute(
                "INSERT INTO corpus (name, adapter, source_url, license_spdx, attribution, "
                "dataset_revision, subset) SELECT name, adapter, source_url, license_spdx, "
                "attribution, dataset_revision, 'dev2000' FROM corpus WHERE subset = 'ci' "
                "RETURNING id"
            ).fetchone()[0]
            ingest(conn, load_ci_fixture(fixtures_dir), "ci")  # nested: a savepoint
            assert (
                conn.execute("SELECT count(*) FROM corpus WHERE id = %s", (other,)).fetchone()[0]
                == 1
            )
            assert (
                conn.execute("SELECT count(*) FROM corpus WHERE subset = 'ci'").fetchone()[0] == 1
            )
        finally:
            conn.rollback()


def test_a_newer_corpus_does_not_change_what_a_corpus_scoped_search_sees(ingest_report, ci_id):
    """M1 served "the newest corpus" (max(corpus.id)): any later corpus, even an empty
    one, took over search. Every search is now scoped to an explicit corpus id."""
    with connect("ops", autocommit=False) as conn:
        try:
            before = [h.chunk_id for h in fts_search(conn, KNOWN_QUESTION, k=5, corpus_id=ci_id)]
            assert before
            newer = conn.execute(
                "INSERT INTO corpus (name, adapter, source_url, license_spdx, attribution, "
                "dataset_revision, subset) VALUES ('empty', 'x', 'x', 'x', 'x', 'x', 'x') "
                "RETURNING id"
            ).fetchone()[0]
            assert newer > ci_id
            after = [h.chunk_id for h in fts_search(conn, KNOWN_QUESTION, k=5, corpus_id=ci_id)]
            assert after == before
            assert fts_search(conn, KNOWN_QUESTION, k=5, corpus_id=newer) == []
        finally:
            conn.rollback()


def test_gold_in_the_database_matches_the_fixture_for_every_question(ingest_report, fixtures_dir):
    """Every supporting fact maps to the question's own paragraph version, sentence ids
    deduplicated and sorted, and nothing else is marked gold."""
    expected = {}
    for r in load_ci_fixture(fixtures_dir).records:
        ctx = dict(zip(r["context"]["title"], r["context"]["sentences"], strict=True))
        per_title: dict[str, set[int]] = {}
        for t, sid in zip(
            r["supporting_facts"]["title"], r["supporting_facts"]["sent_id"], strict=True
        ):
            per_title.setdefault(t, set()).add(int(sid))
        expected[r["id"]] = sorted(
            (t, "".join(ctx[t]), sorted(ids)) for t, ids in per_title.items()
        )
    with connect("ml_ro") as conn:
        rows = conn.execute(
            "SELECT q.external_id, c.title, c.text, g.supporting_sent_ids "
            "FROM question q JOIN question_gold g ON g.question_id = q.id "
            "JOIN chunk c ON c.id = g.chunk_id "
            "WHERE q.corpus_id = (SELECT id FROM corpus WHERE subset = 'ci')"
        ).fetchall()
    actual: dict[str, list] = {}
    for qid, title, text, sids in rows:
        actual.setdefault(qid, []).append((title, text, list(sids)))
    assert {k: sorted(v) for k, v in actual.items()} == expected


# --- or_tsquery --------------------------------------------------------------------------


@pytest.mark.parametrize("text", ["", " ", "the a of and to", "&|!():*<->", "\U0001f600\U0001f525"])
def test_or_tsquery_without_lexemes_is_null_and_matches_nothing(ml_conn, text):
    q, n = ml_conn.execute(
        "SELECT or_tsquery(%(t)s::text, 32) IS NULL, "
        "(SELECT count(*) FROM chunk WHERE tsv @@ or_tsquery(%(t)s::text, 32))",
        {"t": text},
    ).fetchone()
    assert q is True and n == 0


def test_or_tsquery_keeps_the_first_lexemes_in_question_order(ml_conn):
    words = " ".join(f"w{i}x" for i in range(1, 41))
    q = ml_conn.execute("SELECT or_tsquery(%s::text, 32)::text", (words,)).fetchone()[0]
    lexemes = [t.strip().strip("'") for t in q.split("|")]
    assert lexemes == [f"w{i}x" for i in range(1, 33)]


def test_or_tsquery_deduplicates_and_stems(ml_conn):
    q = ml_conn.execute("SELECT or_tsquery('Zebras zebra apples ZEBRA', 32)::text").fetchone()[0]
    assert q == "'zebra' | 'appl'"


@pytest.mark.parametrize(("cap", "expected_operands"), [(0, 1), (-5, 1), (1, 1), (1000, 64)])
def test_or_tsquery_lexeme_cap_is_clamped_to_1_and_64(ml_conn, cap, expected_operands):
    words = " ".join(f"w{i}x" for i in range(100))
    n = ml_conn.execute("SELECT numnode(or_tsquery(%s::text, %s::int))", (words, cap)).fetchone()[0]
    assert n == 2 * expected_operands - 1


def test_or_tsquery_keeps_non_latin_lexemes(ml_conn):
    q = ml_conn.execute("SELECT or_tsquery('Кто основал Москву?', 32)::text").fetchone()[0]
    assert q == "'кто' | 'основал' | 'москву'"


def test_or_tsquery_operator_characters_are_never_operators(ml_conn):
    q = ml_conn.execute("SELECT or_tsquery('foo:* & !bar | (baz <-> qux)', 32)::text").fetchone()[0]
    assert q == "'foo' | 'bar' | 'baz' | 'qux'"


def test_nul_is_rejected_by_postgres_so_the_service_must_strip_it(ml_conn, ci_id):
    # Documents why normalize_query removes NUL: unstripped, it is a driver/DB error.
    with pytest.raises((psycopg.DataError, ValueError)):
        fts_search(ml_conn, "a\x00b", k=5, corpus_id=ci_id)


# --- OR vs AND sentinel (mutation check) ---------------------------------------------


def test_one_unknown_word_does_not_empty_the_results(ml_conn, ci_id):
    """Fails if the request path uses plainto_tsquery / websearch_to_tsquery (AND
    semantics) or joins lexemes with '&': one word absent from the corpus would then
    return nothing."""
    q = KNOWN_QUESTION + " zzqxvwk"
    hits = fts_search(ml_conn, q, k=10, corpus_id=ci_id)
    assert "Jean-Pierre Jeunet" in [h.title for h in hits]
    assert fts_search(ml_conn, q, k=10, mode="and", corpus_id=ci_id) == []


def test_k_bounds_and_rank_numbering(ml_conn, ci_id):
    for k in (1, 3, 20):
        hits = fts_search(ml_conn, "American film director", k=k, corpus_id=ci_id)
        assert len(hits) == k
        assert [h.rank for h in hits] == list(range(1, k + 1))


# --- through the HTTP endpoint ---------------------------------------------------------


@pytest.fixture(scope="module")
def client(ingest_report):
    settings = Settings.from_env()
    conninfo = make_conninfo("", user="ml_ro", password=os.environ["ML_RO_PASSWORD"])
    pool = open_pool(settings, conninfo)
    pool.wait(timeout=10)
    try:
        with TestClient(create_app(settings, retriever=PgRetriever(pool, settings))) as c:
            yield c
    finally:
        pool.close()


def fullwidth(text: str) -> str:
    """ASCII letters -> FULLWIDTH forms (U+FF21...), which NFKC maps back."""
    return "".join(chr(ord(c) + 0xFEE0) if c.isascii() and c.isalpha() else c for c in text)


def test_fullwidth_query_is_nfkc_normalized_and_finds_the_paragraph(client):
    query = fullwidth("Jean-Pierre Jeunet")
    assert query != "Jean-Pierre Jeunet"
    r = client.post("/retrieve", json={"query": query, "config": "fts", "k": 3})
    assert r.status_code == 200
    assert "Jean-Pierre Jeunet" in [x["title"] for x in r.json()["results"]]


def test_known_question_gold_flags_through_the_endpoint(client):
    r = client.post(
        "/retrieve",
        json={"query": KNOWN_QUESTION, "config": "fts", "k": 10, "questionId": KNOWN_QID},
    )
    gold = [x for x in r.json()["results"] if x["gold"]["isGold"]]
    assert [x["title"] for x in gold] == ["Jean-Pierre Jeunet"]
    assert gold[0]["gold"]["sentIds"] == sorted(gold[0]["gold"]["sentIds"])


def test_unknown_question_id_gives_no_gold_and_no_error(client):
    r = client.post(
        "/retrieve",
        json={"query": KNOWN_QUESTION, "config": "fts", "k": 5, "questionId": "f" * 24},
    )
    assert r.status_code == 200
    assert not any(x["gold"]["isGold"] for x in r.json()["results"])


def test_health_with_a_real_database(client):
    body = client.get("/health").json()
    assert {k: body[k] for k in ("status", "modelsLoaded", "db", "corpus")} == {
        "status": "ok",
        "modelsLoaded": [],
        "db": True,
        "corpus": "ci",
    }
