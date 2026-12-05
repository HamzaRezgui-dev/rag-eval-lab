"""DB-1: runtime roles are read-only; api_ro may only INSERT/DELETE request_timing."""

import psycopg
import pytest

from .conftest import connect

FORBIDDEN_FOR_RUNTIME = [
    "INSERT INTO chunk (corpus_id, document_id, ordinal, title, text, sentences) "
    "VALUES (1, 1, 9, 't', 't', '[]')",
    "UPDATE chunk SET title = 'x'",
    "DELETE FROM question",
    "DELETE FROM corpus",
    "TRUNCATE question_gold",
    "CREATE TABLE rag.evil (id int)",
    "CREATE TABLE public.evil (id int)",
    "CREATE SCHEMA evil",
    "DROP TABLE chunk",
    "ALTER TABLE chunk ADD COLUMN x int",
    "CREATE ROLE evil",
    "CREATE EXTENSION IF NOT EXISTS pg_trgm",
]


@pytest.mark.parametrize("role", ["api_ro", "ml_ro"])
@pytest.mark.parametrize("sql", FORBIDDEN_FOR_RUNTIME)
def test_runtime_roles_cannot_write_or_change_schema(ingest_report, role, sql):
    with connect(role) as conn, pytest.raises(psycopg.errors.InsufficientPrivilege):
        conn.execute(sql)


@pytest.mark.parametrize("role", ["api_ro", "ml_ro"])
def test_runtime_roles_can_read_corpus(ingest_report, role):
    with connect(role) as conn:
        assert conn.execute("SELECT count(*) FROM question").fetchone()[0] == 100


def test_api_ro_can_insert_and_delete_request_timing_only(ingest_report):
    with connect("api_ro") as conn:
        conn.execute(
            "INSERT INTO request_timing (config, k, timings, status) VALUES ('fts', 10, '{}', 'ok')"
        )
        conn.execute("DELETE FROM request_timing WHERE created_at < now() + interval '1 day'")
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            conn.execute("SELECT config FROM request_timing")
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            conn.execute("UPDATE request_timing SET status = 'x'")


def test_ml_ro_cannot_touch_request_timing(ingest_report):
    with connect("ml_ro") as conn, pytest.raises(psycopg.errors.InsufficientPrivilege):
        conn.execute("INSERT INTO request_timing (config, k, status) VALUES ('fts', 1, 'ok')")


def test_ops_can_load_data_but_not_change_schema(ingest_report):
    with connect("ops") as conn, pytest.raises(psycopg.errors.InsufficientPrivilege):
        conn.execute("CREATE TABLE rag.evil (id int)")


def test_runtime_roles_have_statement_timeouts(ingest_report):
    for role in ("api_ro", "ml_ro"):
        with connect(role) as conn:
            assert conn.execute("SHOW statement_timeout").fetchone()[0] == "2s"
            with pytest.raises(psycopg.errors.QueryCanceled):
                conn.execute("SELECT pg_sleep(3)")
