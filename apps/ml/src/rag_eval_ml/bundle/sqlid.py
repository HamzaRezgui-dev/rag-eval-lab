"""The only place bundle code builds SQL with identifiers (threat model SQL-2).

Schema and table names never come from a bundle: tables are the fixed TABLES list,
schemas are the template `rag` or a release name matching ^rag_r[1-9][0-9]{0,8}$, and
column names come from the database catalog (the template's own columns), never from a
manifest. Every name is checked here, then quoted with psycopg.sql.Identifier; the SQL
around it is a module constant. Values always travel as bind parameters.

tests/unit/test_sql_safety.py allows exactly these builder functions as the argument of
execute()/copy(), and tests/unit/test_bundle_archive.py checks that they refuse anything
outside the allowlists.
"""

from __future__ import annotations

import re
from collections.abc import Sequence

from psycopg import sql

TEMPLATE_SCHEMA = "rag"
# Load order (parents before children). Same list as public.release_tables() in
# db/migrations/20261222120000_release_schemas.sql (an integration test compares them).
TABLES: tuple[str, ...] = (
    "corpus",
    "document",
    "chunk",
    "question",
    "question_gold",
    "embedder",
    "embedding_set",
    "chunk_embedding",
    "question_embedding",
    "eval_run",
    "eval_result",
)
RELEASE_SCHEMA_RE = re.compile(r"^rag_r[1-9][0-9]{0,8}$")
# A catalog column name of our own schema: lower-case identifiers only.
COLUMN_RE = re.compile(r"^[a-z_][a-z0-9_]{0,62}$")

# What each table ships, read from the template schema `rag` of the dev database inside
# one REPEATABLE READ snapshot. %(corpora)s: every exported corpus id; %(served)s: the
# corpus whose vectors ship; %(embedder)s: the shipped embedder; %(set_id)s: its set.
# Granite (or any other embedder) vectors and sets are never selected.
EXPORT_WHERE = {
    "corpus": "WHERE id = ANY(%(corpora)s::int[]) ORDER BY id",
    "document": "WHERE corpus_id = ANY(%(corpora)s::int[]) ORDER BY id",
    "chunk": "WHERE corpus_id = ANY(%(corpora)s::int[]) ORDER BY id",
    "question": "WHERE corpus_id = ANY(%(corpora)s::int[]) ORDER BY id",
    "question_gold": (
        "WHERE question_id IN (SELECT id FROM rag.question "
        "WHERE corpus_id = ANY(%(corpora)s::int[])) ORDER BY question_id, chunk_id"
    ),
    "embedder": "WHERE id = %(embedder)s::text ORDER BY id",
    "embedding_set": "WHERE id = %(set_id)s::int ORDER BY id",
    "chunk_embedding": (
        "WHERE embedder_id = %(embedder)s::text AND chunk_id IN "
        "(SELECT id FROM rag.chunk WHERE corpus_id = %(served)s::int) ORDER BY chunk_id"
    ),
    "question_embedding": (
        "WHERE embedder_id = %(embedder)s::text AND question_id IN "
        "(SELECT id FROM rag.question WHERE corpus_id = %(served)s::int) ORDER BY question_id"
    ),
    "eval_run": (
        "WHERE corpus_id = ANY(%(corpora)s::int[]) AND status = 'complete' ORDER BY created_at, id"
    ),
    "eval_result": (
        "WHERE run_id IN (SELECT id FROM rag.eval_run WHERE corpus_id = ANY(%(corpora)s::int[]) "
        "AND status = 'complete') ORDER BY run_id, question_id"
    ),
}

EXPORT_COPY_TEMPLATE = "COPY (SELECT {cols} FROM {table} {where}) TO STDOUT (FORMAT csv)"
EXPORT_COUNT_TEMPLATE = "SELECT count(*) FROM (SELECT 1 FROM {table} {where}) s"
IMPORT_COPY_TEMPLATE = "COPY {table} ({cols}) FROM STDIN (FORMAT csv)"
COUNT_TEMPLATE = "SELECT count(*) FROM {table}"


class IdentifierError(ValueError):
    """A schema, table or column name outside the allowlists."""


def check_release_schema(name: str) -> str:
    if not isinstance(name, str) or not RELEASE_SCHEMA_RE.fullmatch(name):
        raise IdentifierError(f"not a release schema name: {name!r}")
    return name


def check_schema(name: str) -> str:
    if name == TEMPLATE_SCHEMA:
        return name
    return check_release_schema(name)


def check_table(name: str) -> str:
    if name not in TABLES:
        raise IdentifierError(f"not a bundle table: {name!r}")
    return name


def check_columns(columns: Sequence[str]) -> list[str]:
    cols = list(columns)
    if not cols or len(set(cols)) != len(cols):
        raise IdentifierError("column list empty or with duplicates")
    for c in cols:
        if not isinstance(c, str) or not COLUMN_RE.fullmatch(c):
            raise IdentifierError(f"not a column name: {c!r}")
    return cols


def _cols(columns: Sequence[str]) -> sql.Composable:
    return sql.SQL(", ").join(sql.Identifier(c) for c in check_columns(columns))


def export_copy_sql(table: str, columns: Sequence[str]) -> sql.Composed:
    t = check_table(table)
    return sql.SQL(EXPORT_COPY_TEMPLATE).format(
        cols=_cols(columns),
        table=sql.Identifier(TEMPLATE_SCHEMA, t),
        where=sql.SQL(EXPORT_WHERE[t]),
    )


def export_count_sql(table: str) -> sql.Composed:
    t = check_table(table)
    return sql.SQL(EXPORT_COUNT_TEMPLATE).format(
        table=sql.Identifier(TEMPLATE_SCHEMA, t), where=sql.SQL(EXPORT_WHERE[t])
    )


def import_copy_sql(schema: str, table: str, columns: Sequence[str]) -> sql.Composed:
    return sql.SQL(IMPORT_COPY_TEMPLATE).format(
        table=sql.Identifier(check_release_schema(schema), check_table(table)),
        cols=_cols(columns),
    )


def count_rows_sql(schema: str, table: str) -> sql.Composed:
    return sql.SQL(COUNT_TEMPLATE).format(
        table=sql.Identifier(check_schema(schema), check_table(table))
    )
