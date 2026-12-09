"""Paired per-question comparison of two stored runs (`ml eval compare-runs`).

For every question both runs evaluated, and for each metric, run B is "better", "worse"
or "tied" against run A on that question's own value (eval_result.metrics). The exact
two-sided sign test on the untied pairs says how likely a split at least that uneven is
if neither run were better (p = 2 x P[X <= min(better, worse)], X ~ Binomial(n, 1/2),
capped at 1). Ties carry no information about the direction and are left out, the
textbook sign test.

Everything comes from the database: the numbers in ADR-039 and the README are this
command's committed output, not a hand calculation.
"""

from __future__ import annotations

import math
from collections.abc import Sequence
from typing import Any

from psycopg import Connection

DEFAULT_METRICS = (
    "hit@1",
    "both_hit@2",
    "both_hit@5",
    "both_hit@10",
    "recall@10",
    "mrr",
    "ndcg@10",
)
GROUPS = ("overall", "bridge", "comparison")

RUN_SQL = """
SELECT id, config_name, config, config_hash, search_mode, subset, corpus_hash, n_questions,
       code_version, status, created_at
FROM eval_run WHERE id = %(id)s::uuid
"""
PAIRED_SQL = """
SELECT q.external_id, q.qtype, a.metrics, b.metrics
FROM eval_result a
JOIN eval_result b ON b.question_id = a.question_id AND b.run_id = %(b)s::uuid
JOIN question q ON q.id = a.question_id
WHERE a.run_id = %(a)s::uuid
ORDER BY q.id
"""


class CompareError(Exception):
    pass


def sign_test_p(better: int, worse: int) -> float:
    """Exact two-sided sign test p-value; 1.0 when there is no untied pair."""
    n = better + worse
    if n == 0:
        return 1.0
    k = min(better, worse)
    tail = math.fsum(math.comb(n, i) for i in range(k + 1)) / 2**n
    return min(1.0, 2 * tail)


def paired_counts(
    rows: Sequence[tuple[str, str, dict[str, float], dict[str, float]]],
    metrics: Sequence[str] = DEFAULT_METRICS,
) -> dict[str, dict[str, dict[str, Any]]]:
    """rows: (question id, qtype, metrics of A, metrics of B). B vs A, per group."""
    out: dict[str, dict[str, dict[str, Any]]] = {}
    for group in GROUPS:
        sel = [r for r in rows if group == "overall" or r[1] == group]
        out[group] = {}
        for m in metrics:
            better = sum(1 for r in sel if r[3][m] > r[2][m])
            worse = sum(1 for r in sel if r[3][m] < r[2][m])
            out[group][m] = {
                "n": len(sel),
                "b_better": better,
                "a_better": worse,
                "ties": len(sel) - better - worse,
                "sign_test_p_two_sided": sign_test_p(better, worse),
                "mean_a": math.fsum(r[2][m] for r in sel) / len(sel) if sel else None,
                "mean_b": math.fsum(r[3][m] for r in sel) / len(sel) if sel else None,
            }
    return out


def _run(conn: Connection, run_id: str) -> dict[str, Any]:
    row = conn.execute(RUN_SQL, {"id": run_id}).fetchone()
    if row is None:
        raise CompareError(f"run {run_id} not found")
    keys = (
        "id config_name config config_hash search_mode subset corpus_hash n_questions "
        "code_version status created_at"
    ).split()
    run = dict(zip(keys, row, strict=True))
    if run["status"] != "complete":
        raise CompareError(f"run {run_id} is {run['status']}, not complete")
    run["id"] = str(run["id"])
    run["created_at"] = run["created_at"].isoformat()
    return run


def compare_runs(
    conn: Connection, a: str, b: str, metrics: Sequence[str] = DEFAULT_METRICS
) -> dict[str, Any]:
    run_a, run_b = _run(conn, a), _run(conn, b)
    if run_a["corpus_hash"] != run_b["corpus_hash"]:
        raise CompareError("the runs are on different corpora; per-question pairs are meaningless")
    rows = conn.execute(PAIRED_SQL, {"a": a, "b": b}).fetchall()
    if not (len(rows) == run_a["n_questions"] == run_b["n_questions"]):
        raise CompareError(
            f"{len(rows)} paired questions for runs of {run_a['n_questions']} and "
            f"{run_b['n_questions']} questions: not the same question set"
        )
    missing = [m for m in metrics if any(m not in r[2] or m not in r[3] for r in rows)]
    if missing:
        raise CompareError(f"metrics missing from the stored results: {missing}")
    return {
        "a": run_a,
        "b": run_b,
        "n_paired": len(rows),
        "test": "exact two-sided sign test on untied pairs; 'b_better' = B > A",
        "groups": paired_counts(rows, metrics),
    }


def compare_md(result: dict[str, Any]) -> str:
    def label(r: dict[str, Any]) -> str:
        top = (r["config"].get("rerank") or {}).get("top_n")
        extra = f", rerank top {top}" if top else ""
        return f"`{r['config_name']}` ({r['search_mode']}{extra}), run `{r['id']}`"

    lines = [
        "# Paired comparison, per question",
        "",
        f"- A: {label(result['a'])}",
        f"- B: {label(result['b'])}",
        f"- subset `{result['a']['subset']}`, {result['n_paired']} paired questions; "
        f"code A `{result['a']['code_version'][:12]}`, B `{result['b']['code_version'][:12]}`",
        f"- {result['test']}",
        "",
    ]
    for group, per in result["groups"].items():
        lines += [
            f"## {group}",
            "",
            "| metric | n | B better | A better | ties | mean A | mean B | p (sign test) |",
            "|---|---|---|---|---|---|---|---|",
        ]
        for m, c in per.items():
            lines.append(
                f"| {m} | {c['n']} | {c['b_better']} | {c['a_better']} | {c['ties']} | "
                f"{c['mean_a']:.4f} | {c['mean_b']:.4f} | {c['sign_test_p_two_sided']:.2g} |"
            )
        lines.append("")
    return "\n".join(lines)
