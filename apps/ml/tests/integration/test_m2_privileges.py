"""M2 privileges (DB-1, ADR-033): the SECURITY DEFINER index functions, what ops can and
cannot do, and that runtime roles cannot write any M2 table.

Tests that build or drop indexes run in one ops transaction and roll it back (DDL is
transactional in Postgres), so the shared `synthetic-bow-384` index is unchanged.
"""

from __future__ import annotations

import psycopg
import pytest

from .conftest import connect
from .synthetic import SYNTH

M2_TABLES = {
    "embedder": "hf_repo",
    "embedding_set": "status",
    "chunk_embedding": "embedder_id",
    "question_embedding": "embedder_id",
    "eval_run": "notes",
    "eval_result": "answer",
}
DEFINER_FUNCTIONS = {
    "build_embedding_index": "rag.build_embedding_index(text, int, int)",
    "drop_embedding_index": "rag.drop_embedding_index(text)",
}
SYNTH_INDEX = "chunk_embedding_hnsw_synthetic_bow_384"


def _indexes(conn) -> dict[str, str]:
    """name -> definition of every index on rag.chunk_embedding."""
    return dict(
        conn.execute(
            "SELECT indexname, indexdef FROM pg_indexes "
            "WHERE schemaname = 'rag' AND tablename = 'chunk_embedding'"
        ).fetchall()
    )


# --- the SECURITY DEFINER functions themselves --------------------------------------------


def test_definer_functions_pin_search_path_and_belong_to_rag_owner(ml_conn):
    rows = ml_conn.execute(
        "SELECT p.proname, p.prosecdef, p.proconfig, pg_get_userbyid(p.proowner) "
        "FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace "
        "WHERE n.nspname = 'rag' AND p.proname = ANY(%s)",
        (list(DEFINER_FUNCTIONS),),
    ).fetchall()
    assert {r[0] for r in rows} == set(DEFINER_FUNCTIONS)
    for name, secdef, config, owner in rows:
        assert secdef, name
        assert owner == "rag_owner", name
        # pg_temp last: a temporary object can never shadow rag.* inside the function.
        assert config == ["search_path=rag, public, pg_temp"], name


def test_no_other_security_definer_function_exists(ml_conn):
    """A new SECURITY DEFINER function widens what ops (or anyone) can do; it must be a
    deliberate, reviewed change that also updates this list."""
    rows = ml_conn.execute(
        "SELECT n.nspname || '.' || p.proname FROM pg_proc p "
        "JOIN pg_namespace n ON n.oid = p.pronamespace "
        "WHERE p.prosecdef AND n.nspname NOT IN ('pg_catalog', 'information_schema')"
    ).fetchall()
    assert sorted(r[0] for r in rows) == sorted(f"rag.{f}" for f in DEFINER_FUNCTIONS)


@pytest.mark.parametrize("signature", sorted(DEFINER_FUNCTIONS.values()))
def test_only_ops_may_execute_the_definer_functions(ml_conn, signature):
    for role, allowed in (("ops", True), ("api_ro", False), ("ml_ro", False), ("public", False)):
        got = ml_conn.execute(
            "SELECT has_function_privilege(%s, %s, 'EXECUTE')", (role, signature)
        ).fetchone()[0]
        assert got is allowed, (role, signature)


@pytest.mark.parametrize("role", ["api_ro", "ml_ro"])
def test_runtime_roles_cannot_drop_an_index_either(embedded, role):
    with connect(role) as conn, pytest.raises(psycopg.errors.InsufficientPrivilege):
        conn.execute("SELECT drop_embedding_index(%s)", (SYNTH.id,))


@pytest.mark.parametrize(
    ("m", "efc", "ok"),
    [
        (4, 16, True),  # lowest m and ef_construction
        (16, 32, True),  # ef_construction == 2 m
        (64, 512, True),  # highest
        (3, 16, False),
        (65, 512, False),
        (16, 15, False),
        (16, 513, False),
        (16, 31, False),  # ef_construction < 2 m
    ],
)
def test_build_parameters_are_bounded_at_the_documented_limits(embedded, m, efc, ok):
    with connect("ops", autocommit=False) as conn:
        try:
            if ok:
                name = conn.execute(
                    "SELECT build_embedding_index(%s, %s, %s)", (SYNTH.id, m, efc)
                ).fetchone()[0]
                assert name == SYNTH_INDEX
                assert f"m='{m}'" in _indexes(conn)[name]
            else:
                with pytest.raises(psycopg.errors.InvalidParameterValue, match="out of range"):
                    conn.execute("SELECT build_embedding_index(%s, %s, %s)", (SYNTH.id, m, efc))
        finally:
            conn.rollback()


def test_the_built_index_is_a_partial_cosine_hnsw_index_for_one_embedder(embedded):
    with connect("ml_ro") as conn:
        definition = _indexes(conn)[SYNTH_INDEX]
    assert "USING hnsw (embedding vector_cosine_ops)" in definition
    assert "m='16'" in definition and "ef_construction='64'" in definition
    assert f"WHERE (embedder_id = '{SYNTH.id}'::text)" in definition


def test_drop_removes_only_the_named_embedders_index(embedded):
    with connect("ops", autocommit=False) as conn:
        try:
            before = _indexes(conn)
            conn.execute("SELECT drop_embedding_index(%s)", (SYNTH.id,))
            after = _indexes(conn)
            assert set(before) - set(after) == {SYNTH_INDEX}
            conn.execute("SELECT drop_embedding_index(%s)", (SYNTH.id,))  # idempotent
        finally:
            conn.rollback()


@pytest.mark.xfail(
    strict=True,
    raises=AssertionError,
    reason=(
        "BUG: rag.embedding_index_name maps '.' and '-' to '_', so two valid embedder ids "
        "that differ only there ('a.b' vs 'a-b') share one index name; building the second "
        "drops the first's HNSW index (DROP INDEX IF EXISTS) and its queries silently fall "
        "back to a full scan"
    ),
)
def test_two_embedders_never_share_an_index_name(embedded):
    twin = SYNTH.id.replace("-", ".")  # 'synthetic.bow.384': a valid, distinct id
    with connect("ops", autocommit=False) as conn:
        try:
            conn.execute(
                "INSERT INTO embedder (id, hf_repo, hf_revision, dims, query_prefix, doc_prefix, "
                "normalize, max_tokens, pooling, runtime, artifact, artifact_sha256) "
                "VALUES (%s, 'test/twin', %s, 384, '', '', true, 512, 'none', 'synthetic', "
                "'synthetic', %s)",
                (twin, "0" * 40, "0" * 64),
            )
            twin_index = conn.execute(
                "SELECT build_embedding_index(%s, 16, 64)", (twin,)
            ).fetchone()[0]
            defs = _indexes(conn)
            assert twin_index != SYNTH_INDEX
            assert any(f"embedder_id = '{SYNTH.id}'::text" in d for d in defs.values())
            assert any(f"embedder_id = '{twin}'::text" in d for d in defs.values())
        finally:
            conn.rollback()


# --- ops: data yes, DDL only through the functions -------------------------------------

OPS_FORBIDDEN = [
    f"DROP INDEX rag.{SYNTH_INDEX}",
    f"ALTER INDEX rag.{SYNTH_INDEX} RENAME TO evil",
    "CREATE INDEX evil ON chunk_embedding (embedder_id)",
    "ALTER TABLE chunk_embedding ADD COLUMN x int",
    "CREATE TEMP TABLE embedder (id text)",
    "CREATE TABLE public.evil (id int)",
    "CREATE FUNCTION rag.evil() RETURNS int LANGUAGE sql AS 'SELECT 1'",
    "CREATE OR REPLACE FUNCTION rag.embedding_index_name(p_embedder text) RETURNS text "
    "LANGUAGE sql IMMUTABLE AS $$ SELECT 'chunk_tsv_gin' $$",
    "ALTER FUNCTION rag.build_embedding_index(text, int, int) SECURITY INVOKER",
    "ALTER FUNCTION rag.build_embedding_index(text, int, int) SET search_path = public",
    "TRUNCATE eval_result",
    "TRUNCATE chunk_embedding",
]


@pytest.mark.parametrize("sql", OPS_FORBIDDEN)
def test_ops_has_no_ddl_of_its_own(embedded, sql):
    with connect("ops") as conn, pytest.raises(psycopg.errors.InsufficientPrivilege):
        conn.execute(sql)


def test_ops_cannot_hand_out_privileges(embedded):
    """Without grant options Postgres only warns ("no privileges were granted"), so check
    the effect, not the error."""
    with connect("ops") as conn:
        conn.execute("GRANT INSERT ON eval_run TO api_ro")
        conn.execute("GRANT EXECUTE ON FUNCTION rag.build_embedding_index(text, int, int) TO ml_ro")
        assert not conn.execute(
            "SELECT has_table_privilege('api_ro', 'rag.eval_run', 'INSERT')"
        ).fetchone()[0]
        assert not conn.execute(
            "SELECT has_function_privilege('ml_ro', "
            "'rag.build_embedding_index(text, int, int)', 'EXECUTE')"
        ).fetchone()[0]


def test_ops_can_write_every_m2_table(embedded):
    """The other side of least privilege: the batch path must not fail on a grant."""
    with connect("ops", autocommit=False) as conn:
        try:
            for table, col in M2_TABLES.items():
                conn.execute(f"UPDATE {table} SET {col} = {col} WHERE false")
                conn.execute(f"DELETE FROM {table} WHERE false")
                conn.execute(f"SELECT count(*) FROM {table}")
        finally:
            conn.rollback()


# --- runtime roles: read-only on every M2 table ----------------------------------------


@pytest.mark.parametrize("role", ["api_ro", "ml_ro"])
@pytest.mark.parametrize("table", sorted(M2_TABLES))
@pytest.mark.parametrize("verb", ["insert", "update", "delete", "truncate"])
def test_runtime_roles_cannot_write_m2_tables(embedded, role, table, verb):
    col = M2_TABLES[table]
    sql = {
        "insert": f"INSERT INTO {table} DEFAULT VALUES",
        "update": f"UPDATE {table} SET {col} = {col}",
        "delete": f"DELETE FROM {table}",
        "truncate": f"TRUNCATE {table}",
    }[verb]
    with connect(role) as conn, pytest.raises(psycopg.errors.InsufficientPrivilege):
        conn.execute(sql)


@pytest.mark.parametrize("role", ["api_ro", "ml_ro"])
def test_runtime_roles_can_read_m2_tables(embedded, role):
    with connect(role) as conn:
        for table in M2_TABLES:
            conn.execute(f"SELECT count(*) FROM {table}")
