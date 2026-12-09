"""Retrieval regression gate on the `ci` subset (plan.md section 9, M3; ADR-038).

`ml eval gate` ingests the committed ci fixture, embeds it with bge (ONNX, the pinned
file), runs the gated configs with EXACT dense search (deterministic: no HNSW graph),
and compares a fixed set of metrics, per question group, with eval/baselines/ci.json.

Regression rule, per config x group x metric:
    current < baseline - tolerance(n)      =>  regression (the gate fails)
    tolerance(n) = max(ABS_MIN, QUESTIONS / n)
with n the size of the question group: one question's worth of change, never less than
0.01. For ci (100 questions: 80 bridge, 20 comparison) that is 0.01 overall, 0.0125
bridge and 0.05 comparison. A metric that improves beyond the tolerance does not fail
the gate; the report says the baseline is out of date.

The gate also fails when the baseline no longer describes what is being measured:
a config whose hash changed, a config or group or metric missing on either side, or a
different corpus (corpus_hash). The gated metrics, groups and tolerance come from this
module, not from the baseline file: a baseline that lists or holds fewer metrics or
groups, or states another tolerance, is refused.
`validate_baseline` checks the shape before the CLI does any work (exit 2).
Embedding hashes may differ across CPUs and are only reported. Baseline updates are
explicit commits (`eval: update baseline`).
"""

from __future__ import annotations

import datetime as dt
from collections.abc import Iterable, Mapping
from typing import Any

GATED_METRICS = ("both_hit@5", "recall@10", "mrr", "ndcg@10")
GATED_GROUPS = ("overall", "bridge", "comparison")
GATE_CONFIGS = ("fts", "dense-bge-exact", "hybrid-exact")
ABS_MIN = 0.01
QUESTIONS = 1
EPS = 1e-9  # float noise: a drop of exactly one question's worth is still allowed
BASELINE_SCHEMA = 1


def tolerance(n: int, abs_min: float = ABS_MIN, questions: int = QUESTIONS) -> float:
    if n <= 0:
        return abs_min
    return max(abs_min, questions / n)


def baseline_entry(outcome: Any) -> dict[str, Any]:
    """What the baseline keeps of one run: hashes and the gated metrics per group."""
    rec = outcome.record
    return {
        "config_name": rec["config_name"],
        "config_hash": rec["config_hash"],
        "search_mode": rec["search_mode"],
        "run_id": outcome.run_id,
        "embeddings_hashes": rec["embeddings_hashes"],
        "groups": {
            g: {
                "n": int(outcome.metrics[g]["n"]),
                **{m: outcome.metrics[g][m] for m in GATED_METRICS},
            }
            for g in GATED_GROUPS
        },
    }


def make_baseline(outcomes: Mapping[str, Any], subset: str = "ci") -> dict[str, Any]:
    first = next(iter(outcomes.values()))
    rec = first.record
    return {
        "schema": BASELINE_SCHEMA,
        "subset": subset,
        "corpus_hash": rec["corpus_hash"],
        "created": dt.datetime.now(dt.UTC).strftime("%Y-%m-%d"),
        "code_version": rec["code_version"],
        "host": {k: rec["host"].get(k) for k in ("label", "cpu_model", "logical_cpus")},
        "metrics": list(GATED_METRICS),
        "groups": list(GATED_GROUPS),
        "tolerance": {
            "rule": "fail if current < baseline - max(abs_min, questions / n)",
            "abs_min": ABS_MIN,
            "questions": QUESTIONS,
        },
        "configs": {stem: baseline_entry(o) for stem, o in outcomes.items()},
    }


def _tolerance_problems(baseline: Mapping[str, Any]) -> list[str]:
    tol = baseline.get("tolerance")
    if not isinstance(tol, dict):
        return ["baseline has no tolerance block"]
    if tol.get("abs_min") != ABS_MIN or tol.get("questions") != QUESTIONS:
        return [
            f"baseline tolerance (abs_min {tol.get('abs_min')!r}, questions "
            f"{tol.get('questions')!r}) differs from the gate's rule (abs_min {ABS_MIN}, "
            f"questions {QUESTIONS}); the rule lives in code (ADR-038)"
        ]
    return []


def validate_baseline(baseline: Any) -> list[str]:
    """Shape problems that make a baseline unusable; checked before any work (exit 2).
    The gated set comes from code (GATED_METRICS x GATED_GROUPS): a baseline that lists
    or holds fewer would silently gate less, so it is refused, not trusted."""
    if not isinstance(baseline, dict):
        return [f"baseline is {type(baseline).__name__}, not a JSON object"]
    problems = []
    if baseline.get("schema") != BASELINE_SCHEMA:
        problems.append(f"baseline schema {baseline.get('schema')!r} != {BASELINE_SCHEMA}")
    for key, required in (("metrics", GATED_METRICS), ("groups", GATED_GROUPS)):
        listed = baseline.get(key)
        if not isinstance(listed, list) or set(required) - set(listed):
            missing = sorted(set(required) - set(listed if isinstance(listed, list) else []))
            problems.append(f"baseline {key} do not cover the gate: missing {missing}")
    problems += _tolerance_problems(baseline)
    configs = baseline.get("configs")
    if not isinstance(configs, dict) or not configs:
        return [*problems, "baseline has no configs"]
    for stem, entry in configs.items():
        groups = entry.get("groups") if isinstance(entry, dict) else None
        if not isinstance(groups, dict) or not isinstance(entry.get("config_hash"), str):
            problems.append(f"baseline config {stem!r} lacks config_hash or groups")
            continue
        for g in GATED_GROUPS:
            vals = groups.get(g)
            if not isinstance(vals, dict):
                problems.append(f"baseline {stem}/{g}: group missing")
                continue
            for m in ("n", *GATED_METRICS):
                if not isinstance(vals.get(m), int | float) or isinstance(vals.get(m), bool):
                    problems.append(f"baseline {stem}/{g}/{m}: missing or not a number")
    return problems


def compare(baseline: Mapping[str, Any], current: Mapping[str, Any]) -> dict[str, Any]:
    """current: the same shape as a baseline (make_baseline of this run's outcomes).
    Gates GATED_METRICS x GATED_GROUPS from code, whatever the baseline lists."""
    # The rule is code (ADR-038), never the file: a baseline saying abs_min 1.0 would
    # otherwise switch the gate off. A different value in the file is a problem.
    abs_min, questions = ABS_MIN, QUESTIONS
    problems: list[str] = []
    rows: list[dict[str, Any]] = []
    for key, required in (("metrics", GATED_METRICS), ("groups", GATED_GROUPS)):
        missing = sorted(set(required) - set(baseline.get(key) or []))
        if missing:
            problems.append(f"baseline {key} do not cover the gate (stale): missing {missing}")
    problems += _tolerance_problems(baseline)
    if baseline.get("schema") != BASELINE_SCHEMA:
        problems.append(f"baseline schema {baseline.get('schema')} != {BASELINE_SCHEMA}")
    if baseline.get("corpus_hash") != current.get("corpus_hash"):
        problems.append("corpus_hash differs from the baseline (the ci fixture changed)")
    base_cfgs, cur_cfgs = baseline.get("configs", {}), current.get("configs", {})
    for stem in sorted(set(base_cfgs) | set(cur_cfgs)):
        b, c = base_cfgs.get(stem), cur_cfgs.get(stem)
        if b is None or c is None:
            side = "baseline" if b is None else "this run"
            problems.append(f"config {stem!r} missing from {side}")
            continue
        if b["config_hash"] != c["config_hash"]:
            problems.append(
                f"config {stem!r} changed (hash {c['config_hash'][:12]} vs baseline "
                f"{b['config_hash'][:12]}): update the baseline explicitly"
            )
            continue
        for g in GATED_GROUPS:
            bg, cg = b["groups"].get(g), c["groups"].get(g)
            if bg is None or cg is None:
                problems.append(f"{stem}/{g}: group missing")
                continue
            if bg["n"] != cg["n"]:
                problems.append(f"{stem}/{g}: n {cg['n']} != baseline {bg['n']}")
                continue
            tol = tolerance(int(bg["n"]), abs_min, questions)
            for m in GATED_METRICS:
                if m not in bg or m not in cg:
                    problems.append(f"{stem}/{g}/{m}: metric missing")
                    continue
                delta = float(cg[m]) - float(bg[m])
                status = "ok"
                if delta < -(tol + EPS):
                    status = "regressed"
                elif delta > tol + EPS:
                    status = "improved"
                rows.append(
                    {
                        "config": stem,
                        "group": g,
                        "metric": m,
                        "n": bg["n"],
                        "baseline": bg[m],
                        "current": cg[m],
                        "delta": delta,
                        "tolerance": tol,
                        "status": status,
                    }
                )
        if b.get("embeddings_hashes") != c.get("embeddings_hashes"):
            rows.append(
                {
                    "config": stem,
                    "group": "-",
                    "metric": "embeddings_hashes",
                    "status": "info: vectors differ bitwise from the baseline host",
                }
            )
    regressions = [r for r in rows if r["status"] == "regressed"]
    improved = [r for r in rows if r["status"] == "improved"]
    return {
        "passed": not regressions and not problems,
        "regressions": regressions,
        "improved": improved,
        "problems": problems,
        "rows": rows,
    }


def report_md(result: Mapping[str, Any], current: Mapping[str, Any]) -> str:
    verdict = "PASS" if result["passed"] else "FAIL"
    lines = [
        f"# Retrieval gate on `ci`: {verdict}",
        "",
        f"- code_version: `{current.get('code_version')}`; host: `{current.get('host')}`",
        f"- rule: fail if current < baseline - max({ABS_MIN}, {QUESTIONS} / n) per group",
        f"- regressions: {len(result['regressions'])}; improved beyond tolerance: "
        f"{len(result['improved'])}; problems: {len(result['problems'])}",
        "",
    ]
    for p in result["problems"]:
        lines.append(f"- PROBLEM: {p}")
    if result["problems"]:
        lines.append("")
    lines += [
        "| config | group | metric | baseline | current | delta | tolerance | status |",
        "|---|---|---|---|---|---|---|---|",
    ]
    for r in result["rows"]:
        if "baseline" not in r:
            lines.append(f"| {r['config']} | - | {r['metric']} | | | | | {r['status']} |")
            continue
        lines.append(
            f"| {r['config']} | {r['group']} | {r['metric']} | {r['baseline']:.4f} | "
            f"{r['current']:.4f} | {r['delta']:+.4f} | {r['tolerance']:.4f} | {r['status']} |"
        )
    lines.append("")
    return "\n".join(lines)


def gate_configs(names: Iterable[str] | None) -> list[str]:
    return list(names) if names else list(GATE_CONFIGS)
