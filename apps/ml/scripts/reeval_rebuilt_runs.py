"""Re-check stored rebuilt-index HNSW runs against the per-group rebuild tolerance.

Reads the per-group metric tables of committed run reports (eval/reports/<subset>/runs,
4 decimals, so each difference carries up to 1e-4 of rounding) and applies
rag_eval_ml.eval.runner.rebuild_tolerance. No database, no re-run.

    PYTHONPATH=src python -I scripts/reeval_rebuilt_runs.py <runs_dir> <first:...:first:rebuilt> ...
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from rag_eval_ml.eval.runner import GROUPS, rebuild_tolerance


def load(runs: Path, run_id: str) -> dict[str, dict[str, str]]:
    (path,) = runs.glob(f"*-{run_id[:8]}.md")
    rows: dict[str, dict[str, str]] = {}
    groups: list[str] | None = None
    for line in path.read_text(encoding="utf-8").splitlines():
        if line.startswith("| metric |"):
            groups = [c.strip() for c in line.strip().strip("|").split("|")][1:]
        elif groups and line.startswith("| ") and not line.startswith("|---"):
            cells = [c.strip() for c in line.strip().strip("|").split("|")]
            rows[cells[0]] = dict(zip(groups, cells[1:], strict=True))
    return rows


def main(runs: Path, specs: list[str]) -> None:
    print("| rebuilt run | compared with | group | n | max abs diff | tolerance | margin |")
    print("|---|---|---|---|---|---|---|")
    for spec in specs:
        *firsts, rebuilt = spec.split(":")
        b = load(runs, rebuilt)
        for first in firsts:
            a = load(runs, first)
            for g in GROUPS:
                n = int(a["n"][g])
                keys = [k for k in a if k != "n" and k in b and k != "both_hit@1"]
                d = max(abs(float(a[k][g]) - float(b[k][g])) for k in keys)
                tol = rebuild_tolerance(n)
                margin = "no difference" if d == 0 else f"{tol / d:.1f}x"
                ids = f"`{rebuilt[:8]}` | `{first[:8]}`"
                print(f"| {ids} | {g} | {n} | {d:.4f} | {tol:.4f} | {margin} |")


if __name__ == "__main__":
    main(Path(sys.argv[1]), sys.argv[2:])
