"""Integration tests need a Postgres initialized by db/init and migrated by dbmate.

Connection: PGHOST, PGPORT, PGDATABASE from the env; one password variable per role
(OPS_PASSWORD, API_RO_PASSWORD, ML_RO_PASSWORD). Skipped when PGHOST is not set.
"""

from __future__ import annotations

import os

import psycopg
import pytest
from psycopg.conninfo import make_conninfo

from rag_eval_ml.ingest import ingest, load_ci_fixture

ROLE_PASSWORD_ENV = {"ops": "OPS_PASSWORD", "api_ro": "API_RO_PASSWORD", "ml_ro": "ML_RO_PASSWORD"}


def pytest_collection_modifyitems(config, items):
    for item in items:
        if "/integration/" in str(item.fspath):
            item.add_marker(pytest.mark.integration)
            if not os.environ.get("PGHOST"):
                item.add_marker(pytest.mark.skip(reason="PGHOST not set"))


def connect(role: str, autocommit: bool = True) -> psycopg.Connection:
    password = os.environ[ROLE_PASSWORD_ENV[role]]
    return psycopg.connect(make_conninfo("", user=role, password=password), autocommit=autocommit)


@pytest.fixture(scope="session")
def ingest_report(fixtures_dir):
    with connect("ops", autocommit=False) as conn:
        return ingest(conn, load_ci_fixture(fixtures_dir), "ci")


@pytest.fixture(scope="session")
def ci_id(ingest_report) -> int:
    """Id of the session's `ci` corpus (every search is scoped to an explicit corpus)."""
    with connect("ml_ro") as conn:
        return conn.execute("SELECT id FROM corpus WHERE subset = 'ci'").fetchone()[0]


@pytest.fixture
def ml_conn(ingest_report):
    with connect("ml_ro") as conn:
        yield conn


@pytest.fixture
def api_conn(ingest_report):
    with connect("api_ro") as conn:
        yield conn


@pytest.fixture(scope="session")
def embedded(ingest_report):
    """Embed the ci corpus with the synthetic embedder, crashing once halfway.

    Session-scoped: every M2 module shares one ready `synthetic-bow-384` set and its
    HNSW index. Tests that change it work in a rolled-back transaction or restore it."""
    from rag_eval_ml.embed import embed_corpus

    from .synthetic import SYNTH, SyntheticEmbedder, ci_corpus_id, ops_vec_conn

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
    """Make `dense:synthetic` configs resolvable through the embedder registry."""
    from rag_eval_ml.embedders.registry import REGISTRY

    from .synthetic import SYNTH

    monkeypatch.setitem(REGISTRY, "synthetic", SYNTH)
