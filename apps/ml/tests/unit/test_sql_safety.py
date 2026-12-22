"""Static guard for SQL-1: no application code builds SQL (or tsquery syntax) from strings
at runtime. Every execute() gets a string literal or a module-level constant, and every
module-level SQL constant uses only named bind parameters.

One exception (SQL-2, M5 bundles): statements that need a schema, table or column name
come from the builder functions of rag_eval_ml.bundle.sqlid, which check each name
against an allowlist and quote it with psycopg.sql.Identifier around a module constant.
A call to one of those builders is allowed as the statement; the second test below
checks that the builders themselves only ever format module constants."""

import ast
import re
from pathlib import Path

import rag_eval_ml

SRC = Path(rag_eval_ml.__file__).resolve().parent
EXEC_METHODS = {"execute", "executemany", "copy"}
SQLID_MODULE = "rag_eval_ml.bundle.sqlid"
IDENT_BUILDERS = {"export_copy_sql", "export_count_sql", "import_copy_sql", "count_rows_sql"}


def _imported_builders(tree: ast.Module) -> set[str]:
    out = set()
    for node in tree.body:
        if isinstance(node, ast.ImportFrom) and node.module == SQLID_MODULE:
            out |= {a.asname or a.name for a in node.names if a.name in IDENT_BUILDERS}
    return out


def _own_constants(tree: ast.Module) -> dict[str, ast.expr]:
    out = {}
    for node in tree.body:
        if isinstance(node, ast.Assign) and len(node.targets) == 1:
            target = node.targets[0]
            if isinstance(target, ast.Name):
                out[target.id] = node.value
    return out


def _module_constants(tree: ast.Module) -> dict[str, ast.expr]:
    """Module-level assignments, plus names imported from other rag_eval_ml modules
    (resolved to their assignment in the source module, so they get the same check)."""
    out = _own_constants(tree)
    for node in tree.body:
        if isinstance(node, ast.ImportFrom) and (node.module or "").startswith("rag_eval_ml."):
            rel = node.module.split(".", 1)[1].replace(".", "/") + ".py"
            src = SRC / rel
            if not src.exists():
                continue
            theirs = _own_constants(ast.parse(src.read_text(encoding="utf-8")))
            for alias in node.names:
                if alias.name in theirs:
                    out[alias.asname or alias.name] = theirs[alias.name]
    return out


def _is_plain_string(node: ast.expr) -> bool:
    return isinstance(node, ast.Constant) and isinstance(node.value, str)


def test_every_execute_uses_a_static_sql_string():
    offenders = []
    for path in SRC.rglob("*.py"):
        tree = ast.parse(path.read_text(encoding="utf-8"))
        consts = _module_constants(tree)
        builders = _imported_builders(tree)
        for node in ast.walk(tree):
            if not (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)):
                continue
            if node.func.attr not in EXEC_METHODS or not node.args:
                continue
            if not _allowed(node.args[0], consts, builders):
                offenders.append(f"{path.name}:{node.lineno}")
    assert offenders == []


def _allowed(arg: ast.expr, consts: dict[str, ast.expr], builders: set[str]) -> bool:
    """A string literal, a module-level string constant, `A if cond else B` of those, or
    a call to an identifier builder imported from rag_eval_ml.bundle.sqlid."""
    if isinstance(arg, ast.IfExp):
        return _allowed(arg.body, consts, builders) and _allowed(arg.orelse, consts, builders)
    if isinstance(arg, ast.Call) and isinstance(arg.func, ast.Name):
        return arg.func.id in builders
    return _is_plain_string(arg) or (
        isinstance(arg, ast.Name) and arg.id in consts and _is_plain_string(consts[arg.id])
    )


def test_identifier_builders_only_format_module_constants():
    """In sqlid.py, sql.SQL() wraps only a *_TEMPLATE constant, an EXPORT_WHERE entry
    (itself a dict of constants) or the ", " separator; names go through sql.Identifier."""
    path = SRC / "bundle" / "sqlid.py"
    tree = ast.parse(path.read_text(encoding="utf-8"))
    consts = _own_constants(tree)
    calls = [
        n
        for n in ast.walk(tree)
        if isinstance(n, ast.Call)
        and isinstance(n.func, ast.Attribute)
        and n.func.attr == "SQL"
        and isinstance(n.func.value, ast.Name)
        and n.func.value.id == "sql"
    ]
    assert len(calls) >= 4
    for call in calls:
        (arg,) = call.args
        ok = (
            (isinstance(arg, ast.Name) and arg.id.endswith("_TEMPLATE") and arg.id in consts)
            or (
                isinstance(arg, ast.Subscript)
                and isinstance(arg.value, ast.Name)
                and arg.value.id == "EXPORT_WHERE"
            )
            or (_is_plain_string(arg) and arg.value == ", ")
        )
        assert ok, f"sqlid.py:{call.lineno}"
    where = consts["EXPORT_WHERE"]
    assert isinstance(where, ast.Dict)
    assert all(_is_plain_string(v) for v in where.values)
    for name, value in consts.items():
        if name.endswith("_TEMPLATE"):
            assert _is_plain_string(value), name
            assert "%" not in value.value, name  # values only as bind parameters elsewhere


def test_sql_constants_only_use_named_bind_parameters():
    for path in SRC.rglob("*.py"):
        tree = ast.parse(path.read_text(encoding="utf-8"))
        for name, value in _own_constants(tree).items():
            if name.endswith("_SQL") or name.startswith("MATCHED_"):
                assert _is_plain_string(value), name
                text = value.value
                # Only %(name)s placeholders; no %s/{} formatting slots.
                stripped = re.sub(r"%\(\w+\)s", "", text)
                assert "%" not in stripped and "{" not in stripped, f"{path.name}:{name}"
