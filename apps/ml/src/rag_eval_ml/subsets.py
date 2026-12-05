"""Deterministic, type-stratified question subsets (plan.md section 6).

Questions are ordered by sha256(seed + ":" + question_id). Each question type gets a
quota proportional to its share of the input (largest remainder method), and the first
`quota` questions of each type in hash order are taken. The result is returned in hash
order. The same input always yields the same subset, whatever the input order.
"""

from __future__ import annotations

import hashlib
from collections.abc import Iterable
from dataclasses import dataclass

SUBSET_SEED = "rag-eval-lab-v1"

# None means "all questions".
SUBSET_SIZES: dict[str, int | None] = {"ci": 100, "dev2000": 2000, "full": None}


@dataclass(frozen=True)
class QuestionRef:
    id: str
    type: str


def hash_key(question_id: str, seed: str = SUBSET_SEED) -> str:
    return hashlib.sha256(f"{seed}:{question_id}".encode()).hexdigest()


def stratified_quotas(counts: dict[str, int], n: int) -> dict[str, int]:
    """Split n across types in proportion to counts (largest remainder, ties by name)."""
    total = sum(counts.values())
    if n >= total:
        return dict(counts)
    exact = {t: n * c / total for t, c in counts.items()}
    quotas = {t: int(v) for t, v in exact.items()}
    remaining = n - sum(quotas.values())
    order = sorted(counts, key=lambda t: (-(exact[t] - quotas[t]), t))
    for t in order[:remaining]:
        quotas[t] += 1
    return quotas


def select_subset(
    questions: Iterable[QuestionRef], n: int | None, seed: str = SUBSET_SEED
) -> list[str]:
    """Return the ids of the subset, in hash order."""
    items = sorted({q.id: q for q in questions}.values(), key=lambda q: hash_key(q.id, seed))
    if n is None or n >= len(items):
        return [q.id for q in items]
    counts: dict[str, int] = {}
    for q in items:
        counts[q.type] = counts.get(q.type, 0) + 1
    quotas = stratified_quotas(counts, n)
    taken: dict[str, int] = {t: 0 for t in counts}
    selected: list[str] = []
    for q in items:
        if taken[q.type] < quotas[q.type]:
            taken[q.type] += 1
            selected.append(q.id)
    return selected
