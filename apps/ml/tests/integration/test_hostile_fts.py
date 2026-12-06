"""SQL-1 / DOS-5: hostile inputs never cause a 500; they return results or an empty list."""

import os

import pytest
from fastapi.testclient import TestClient
from psycopg.conninfo import make_conninfo

from rag_eval_ml.api.app import create_app
from rag_eval_ml.config import Settings
from rag_eval_ml.retrieval.fts import fts_search
from rag_eval_ml.retrieval.pg import PgRetriever, open_pool

HOSTILE = [
    "'",
    "''",
    "\\",
    "&|!():*<->",
    "%",
    "_",
    "a\x00b",
    "x" * 300,
    "the a of and to",  # only stopwords
    "Кто основал Москву?",
    "東京タワーは何年に建てられましたか",
    "😀🔥💯",
    "foo:* & !bar | (baz <-> qux)",
    "'; DROP TABLE chunk; --",
    "Robert'); DELETE FROM question;--",
    "a\\'b ''c'' \\\\d",
    "<script>alert(1)</script>",
    "a" + " b" * 140,
]


@pytest.mark.parametrize("query", HOSTILE)
def test_fts_search_survives_hostile_input(ml_conn, query, ci_id):
    hits = fts_search(ml_conn, query.replace("\x00", ""), k=10, corpus_id=ci_id)
    assert isinstance(hits, list)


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


@pytest.mark.parametrize("query", HOSTILE)
def test_retrieve_endpoint_returns_200_for_hostile_input(client, query):
    r = client.post("/retrieve", json={"query": query, "config": "fts", "k": 10})
    assert r.status_code == 200, r.text
    assert isinstance(r.json()["results"], list)


def test_stopword_only_query_is_empty_not_error(client):
    r = client.post("/retrieve", json={"query": "the a of", "config": "fts"})
    assert r.status_code == 200 and r.json()["results"] == []


def test_tables_survive_injection_attempts(ml_conn):
    assert ml_conn.execute("SELECT count(*) FROM question").fetchone()[0] == 100
