"""Relevance-gate calibration (threat model PI-6, Hamza 2026-12-10, Q-M4-3).

The api's gate (`apps/api/src/ask/relevance-gate.ts`) skips generation for a FREE-TEXT
ask when the top-1 retrieval score of its config is below a threshold. This module
measures that score exactly as the api sees it: `POST /retrieve` on ml-serve with the
question as free text (no questionId) and the api's default k, for

- the gen200 questions (the threshold must sit below every one of them),
- the other questions of the served corpus (a held-out check: how many real
  dataset-style questions the threshold would gate),
- a committed list of clearly off-topic asks (how many the gate stops).

Threshold rule: the gen200 minimum rounded DOWN to two significant digits, strictly
below it, then SLACK_STEPS more steps of that second digit (`threshold_below`; ADR-044
amendment 2026-12-12: Hamza chose one step of slack, dense 0.61 -> 0.60, because the
margin over the gen200 minimum 0.611671 was only 0.0017). The same rule applies to every
config. Scores are per config and not comparable across configs.
"""

from __future__ import annotations

import json
import math
import statistics
import urllib.error
import urllib.request
from collections.abc import Sequence
from typing import Any

HTTP_TIMEOUT_S = 10.0
# Steps of the second significant digit below the strict rounding (ADR-044 amendment).
SLACK_STEPS = 1


class RetrieveClient:
    """ml-serve `POST /retrieve` (internal network; stdlib only)."""

    def __init__(self, base_url: str, timeout: float = HTTP_TIMEOUT_S):
        self.url = base_url.rstrip("/") + "/retrieve"
        self.timeout = timeout

    def top1(self, query: str, config: str, k: int) -> float | None:
        """Top-1 score, or None when nothing is retrieved (the api answers no_passages
        then, without generating, so the gate is not needed)."""
        body = json.dumps({"query": query, "config": config, "k": k}).encode()
        req = urllib.request.Request(  # noqa: S310 (internal URL from config)
            self.url, data=body, method="POST", headers={"Content-Type": "application/json"}
        )
        with urllib.request.urlopen(req, timeout=self.timeout) as resp:  # noqa: S310
            results = json.loads(resp.read().decode())["results"]
        return float(results[0]["score"]) if results else None


def threshold_below(minimum: float, slack_steps: int = 0) -> float:
    """Largest number with two significant digits that is strictly below `minimum`
    (minimum > 0), then `slack_steps` more steps of the second significant digit of the
    minimum. 0.6123 -> 0.61; 0.61 -> 0.6; 0.016393 -> 0.016. With slack_steps=1:
    0.611671 -> 0.6; 0.6 -> 0.58; 0.016393 -> 0.015."""
    if minimum <= 0 or not math.isfinite(minimum):
        raise ValueError(f"need a positive minimum, got {minimum}")
    if slack_steps < 0:
        raise ValueError(f"slack_steps must be >= 0, got {slack_steps}")
    step = 10 ** (math.floor(math.log10(minimum)) - 1)
    t = math.floor(minimum / step) * step
    if t >= minimum:
        t -= step
    t -= slack_steps * step
    t = float(f"{t:.10g}")
    if t <= 0:
        raise ValueError(f"slack_steps={slack_steps} leaves no positive threshold below {minimum}")
    return t


def distribution(values: Sequence[float | None]) -> dict[str, Any]:
    vals = sorted(v for v in values if v is not None)
    n_none = sum(1 for v in values if v is None)
    if not vals:
        return {"n": len(values), "n_no_results": n_none}

    def pct(p: float) -> float:
        return round(vals[min(len(vals) - 1, round(p * (len(vals) - 1)))], 6)

    return {
        "n": len(values),
        "n_no_results": n_none,
        "min": round(vals[0], 6),
        "p01": pct(0.01),
        "p05": pct(0.05),
        "p25": pct(0.25),
        "p50": round(statistics.median(vals), 6),
        "p75": pct(0.75),
        "max": round(vals[-1], 6),
    }


def below(values: Sequence[float | None], threshold: float) -> int:
    """How many would be gated: a score strictly below the threshold (the api's rule)."""
    return sum(1 for v in values if v is not None and v < threshold)


def calibrate(
    gen200: Sequence[float | None],
    others: Sequence[float | None],
    offtopic: Sequence[float | None],
    slack_steps: int = SLACK_STEPS,
) -> dict[str, Any]:
    present = [v for v in gen200 if v is not None]
    if len(present) != len(gen200):
        raise ValueError("a gen200 question retrieved nothing: cannot calibrate")
    gmin = min(present)
    t = threshold_below(gmin, slack_steps)
    return {
        "threshold": t,
        "slack_steps": slack_steps,
        "threshold_no_slack": threshold_below(gmin),
        "gen200_min": round(gmin, 6),
        "margin": round(gmin - t, 6),
        "gen200_below": below(gen200, t),
        "others_below": below(others, t),
        "offtopic_below": below(offtopic, t),
        "offtopic_no_results": sum(1 for v in offtopic if v is None),
        "offtopic_n": len(offtopic),
        "others_n": len(others),
        "distribution": {
            "gen200": distribution(gen200),
            "others": distribution(others),
            "offtopic": distribution(offtopic),
        },
    }
