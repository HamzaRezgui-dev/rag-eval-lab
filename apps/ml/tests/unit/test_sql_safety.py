"""Static guard for SQL-1: no application code builds SQL (or tsquery syntax) from strings
at runtime. Every execute() gets a string literal or a module-level constant, and every
module-level SQL constant uses only named bind parameters."""

import ast
import re
from pathlib import Path

import rag_eval_ml

SRC = Path(rag_eval_ml.__file__).resolve().parent
EXEC_METHODS = {"execute", "executemany", "copy"}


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
        for node in ast.walk(tree):
            if not (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)):
                continue
            if node.func.attr not in EXEC_METHODS or not node.args:
                continue
            if not _allowed(node.args[0], consts):
                offenders.append(f"{path.name}:{node.lineno}")
    assert offenders == []


def _allowed(arg: ast.expr, consts: dict[str, ast.expr]) -> bool:
    """A string literal, a module-level string constant, or `A if cond else B` of those."""
    if isinstance(arg, ast.IfExp):
        return _allowed(arg.body, consts) and _allowed(arg.orelse, consts)
    return _is_plain_string(arg) or (
        isinstance(arg, ast.Name) and arg.id in consts and _is_plain_string(consts[arg.id])
    )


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
