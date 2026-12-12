"""Keeps pip-audit waivers honest (ADR-047). Reads `pip-audit --format json` on stdin.

Usage: pip-audit ... --format json | python pip-audit-waivers.py <review YYYY-MM-DD> <ID>...

The strict pip-audit line in CI already fails on any vulnerability that is not waived.
This check fails when a waiver should be reconsidered:
  - a waived ID now has a fix version (upgrade the package and drop the waiver),
  - a waived ID is no longer reported (the waiver is stale: drop it),
  - the review date has passed (re-check upstream, then extend or drop the waiver).
Standard library only: it runs on the runner's Python, before any venv.
"""

import datetime
import json
import sys


def main(argv: list[str]) -> int:
    if len(argv) < 3:
        print(__doc__, file=sys.stderr)
        return 2
    review = datetime.date.fromisoformat(argv[1])
    waived = set(argv[2:])
    report = json.load(sys.stdin)

    seen: dict[str, tuple[str, str, list[str]]] = {}
    for dep in report.get("dependencies", []):
        for vuln in dep.get("vulns", []):
            ids = {vuln["id"], *vuln.get("aliases", [])}
            for wid in waived & ids:
                seen[wid] = (dep["name"], dep["version"], vuln.get("fix_versions", []))

    problems = []
    for wid in sorted(waived):
        if wid not in seen:
            problems.append(f"{wid}: waived but no longer reported; remove the waiver")
            continue
        name, version, fixes = seen[wid]
        if fixes:
            problems.append(
                f"{wid}: {name} {version} now has a fix ({', '.join(fixes)}); "
                "bump the pin with `make lock` and remove the waiver"
            )
        else:
            print(f"waiver {wid}: {name} {version}, still no fix version (review {review})")

    today = datetime.datetime.now(datetime.UTC).date()
    if today > review:
        problems.append(f"review date {review} has passed; re-check upstream and update ADR-047")

    for p in problems:
        print(f"::error title=pip-audit waiver::{p}")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
