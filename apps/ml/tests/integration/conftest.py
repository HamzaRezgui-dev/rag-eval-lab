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


@pytest.fixture
def ml_conn(ingest_report):
    with connect("ml_ro") as conn:
        yield conn


@pytest.fixture
def api_conn(ingest_report):
    with connect("api_ro") as conn:
        yield conn
