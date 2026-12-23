"""Keeps the Trivy image waivers honest (ADR-052), like pip-audit-waivers.py does.

Usage: python3 trivy-waivers.py <waiver.yaml> < <unfiltered `trivy image --format json`>

The filtered scan already fails on any finding that is not waived. This check fails when:
  - a waiver has no `paths` or no `expired_at` (it would be too wide, or never end),
  - `expired_at` has been reached,
  - a waived ID is no longer reported at its path (the waiver is stale: drop it).
Reads only the flat subset of YAML those files use, so the standard library is enough.
"""

import datetime
import json
import re
import sys
from pathlib import Path

ENTRY = re.compile(r"^  - id: (\S+)$")
PATHS = re.compile(r"^    paths: \[([^\]]+)\]$")
EXPIRY = re.compile(r"^    expired_at: (\d{4}-\d{2}-\d{2})$")


def parse(text: str) -> list[dict]:
    waivers: list[dict] = []
    for line in text.splitlines():
        if m := ENTRY.match(line):
            waivers.append({"id": m[1], "paths": [], "expires": None})
        elif re.match(r"^\s*-?\s*id:", line):
            raise ValueError(f"unexpected layout: {line!r}")
        elif waivers and (m := PATHS.match(line)):
            waivers[-1]["paths"] = [p.strip() for p in m[1].split(",")]
        elif waivers and (m := EXPIRY.match(line)):
            waivers[-1]["expires"] = datetime.date.fromisoformat(m[1])
    return waivers


def main(argv: list[str]) -> int:
    if len(argv) != 2:
        print(__doc__, file=sys.stderr)
        return 2
    waivers = parse(Path(argv[1]).read_text(encoding="utf-8"))
    reported = {
        (vuln["VulnerabilityID"], vuln.get("PkgPath") or result["Target"])
        for result in json.load(sys.stdin).get("Results", [])
        for vuln in result.get("Vulnerabilities") or []
    }

    today = datetime.datetime.now(datetime.UTC).date()
    problems = [] if waivers else ["no waiver found in the file; delete it"]
    for w in waivers:
        wid, expires = w["id"], w["expires"]
        if not w["paths"] or expires is None:
            problems.append(f"{wid}: needs `paths` and `expired_at`")
            continue
        if today >= expires:
            problems.append(f"{wid}: waiver expired on {expires}; re-check upstream, see ADR-052")
        for path in w["paths"]:
            if (wid, path) not in reported:
                problems.append(f"{wid}: no longer reported in {path}; remove the waiver")
            else:
                print(f"waiver {wid}: {path}, expires {expires}")

    for p in problems:
        print(f"::error title=trivy waiver::{p}")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
