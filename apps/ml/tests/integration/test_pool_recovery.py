"""Regression (first CI run): after the database drops ml-serve's pooled connection (db
restart or recreate, OOM kill, pg_terminate_backend), readiness and search must recover on
the next request instead of answering 503 once per dead pooled connection.

A role may terminate its own sessions, so ml_ro kills the pool's backends itself: no
superuser needed.
"""

import os

import pytest
from fastapi.testclient import TestClient
from psycopg.conninfo import make_conninfo

from rag_eval_ml.api.app import create_app
from rag_eval_ml.config import Settings
from rag_eval_ml.retrieval.pg import PgRetriever, open_pool

from .conftest import connect

APP_NAME = "ml-serve-recovery-test"


def _kill_pool_backends() -> int:
    with connect("ml_ro") as conn:
        return conn.execute(
            "SELECT count(pg_terminate_backend(pid)) FROM pg_stat_activity "
            "WHERE usename = 'ml_ro' AND application_name = %s AND pid <> pg_backend_pid()",
            (APP_NAME,),
        ).fetchone()[0]


@pytest.fixture
def client(ingest_report):
    settings = Settings.from_env()
    conninfo = make_conninfo("", user="ml_ro", password=os.environ["ML_RO_PASSWORD"])
    pool = open_pool(settings, conninfo, application_name=APP_NAME)
    pool.wait(timeout=10)
    try:
        with TestClient(create_app(settings, retriever=PgRetriever(pool, settings))) as c:
            yield c
    finally:
        pool.close()


def test_health_recovers_right_after_the_pooled_connection_is_killed(client):
    assert client.get("/health").status_code == 200
    assert _kill_pool_backends() >= 1
    r = client.get("/health")
    assert r.status_code == 200, r.text
    assert r.json()["db"] is True


def test_search_recovers_right_after_the_pooled_connection_is_killed(client):
    body = {"query": "Delmer Daves director", "config": "fts", "k": 3}
    assert client.post("/retrieve", json=body).status_code == 200
    assert _kill_pool_backends() >= 1
    r = client.post("/retrieve", json=body)
    assert r.status_code == 200, r.text
    assert len(r.json()["results"]) == 3
