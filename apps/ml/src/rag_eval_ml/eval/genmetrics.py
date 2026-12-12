"""Generation metrics for the gen200 eval (plan section 9, ADR-011). Pure functions.

EM and F1 follow the official HotpotQA evaluation script (`hotpot_evaluate_v1.py` at
commit fa3a36370899e1d85822de61e58c85ea19993154, https://github.com/hotpotqa/hotpot,
Apache-2.0; adapted, attribution here): `normalize_answer` (lower case, drop
ASCII punctuation, drop the articles a/an/the, collapse whitespace), exact match on the
normalized strings, and token F1 where a yes/no/noanswer prediction or gold that differs
from the other side scores 0. Ported line by line; the tests use hand-computed cases.

Citations: precision = cited gold / cited (undefined without citations), recall = cited
gold / gold paragraphs (2 per HotpotQA question). The ceiling "gold in prompt" is the
same recall for the passages that were in the prompt.

Compliance: an /internal/answer result is compliant when the model's output was valid
(schema JSON, citations in range, not cut by max_tokens): `answered`. `invalid_output`
and `truncated` are non-compliant. Infrastructure errors (timeouts, llm unavailable)
are neither: they are counted apart and excluded from the rate, and a run with any of
them says so in its summary.
"""

from __future__ import annotations

import re
import statistics
import string
from collections import Counter
from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from typing import Any

NOT_IN_PASSAGES = "not in the passages"  # apps/api/src/ask/prompt.ts NOT_IN_PASSAGES
NON_COMPLIANT = frozenset({"invalid_output", "truncated"})

_ARTICLES = re.compile(r"\b(a|an|the)\b")
_PUNCT = frozenset(string.punctuation)


def normalize_answer(s: str) -> str:
    """Official HotpotQA normalization (same order as the script)."""
    s = s.lower()
    s = "".join(ch for ch in s if ch not in _PUNCT)
    s = _ARTICLES.sub(" ", s)
    return " ".join(s.split())


def exact_match(prediction: str, gold: str) -> float:
    return float(normalize_answer(prediction) == normalize_answer(gold))


def f1_precision_recall(prediction: str, gold: str) -> tuple[float, float, float]:
    """Official HotpotQA token F1, precision, recall."""
    p, g = normalize_answer(prediction), normalize_answer(gold)
    zero = (0.0, 0.0, 0.0)
    if p in ("yes", "no", "noanswer") and p != g:
        return zero
    if g in ("yes", "no", "noanswer") and p != g:
        return zero
    p_tokens, g_tokens = p.split(), g.split()
    common = Counter(p_tokens) & Counter(g_tokens)
    same = sum(common.values())
    if same == 0:
        return zero
    precision = same / len(p_tokens)
    recall = same / len(g_tokens)
    return (2 * precision * recall) / (precision + recall), precision, recall


def f1_score(prediction: str, gold: str) -> float:
    return f1_precision_recall(prediction, gold)[0]


def is_abstention(answer: str) -> bool:
    return normalize_answer(answer) == normalize_answer(NOT_IN_PASSAGES)


def citation_scores(cited: Sequence[int], gold: Iterable[int]) -> dict[str, float | None]:
    """precision is None when nothing was cited; recall is None without gold."""
    cited_set, gold_set = set(cited), set(gold)
    hit = len(cited_set & gold_set)
    return {
        "citation_precision": hit / len(cited_set) if cited_set else None,
        "citation_recall": hit / len(gold_set) if gold_set else None,
    }


def premise_text(passages: Sequence[tuple[str, str]]) -> str:
    """HHEM premise from (title, text) passages, in the given order: "title. text"
    (the passage text as embedded, `document_text`), blank line between passages."""
    return "\n\n".join(f"{title}. {text}" for title, text in passages)


@dataclass(frozen=True)
class Judged:
    """One question's generation outcome, after scoring."""

    qtype: str
    status: str  # answered | invalid_output | truncated | <infrastructure error code>
    em: float | None = None
    f1: float | None = None
    abstained: bool = False
    n_citations: int = 0
    citation_precision: float | None = None
    citation_recall: float | None = None
    gold_in_prompt_recall: float | None = None
    hhem: float | None = None  # premise: cited passages (all in prompt if none cited)
    hhem_all: float | None = None  # premise: every passage in the prompt


def judge(
    qtype: str,
    status: str,
    answer: str | None,
    gold_answer: str,
    cited: Sequence[int],
    in_prompt: Sequence[int],
    gold_chunks: Sequence[int],
) -> Judged:
    """Answer-side metrics for one question (HHEM is added by the caller)."""
    if status != "answered":
        return Judged(qtype=qtype, status=status)
    ans = answer or ""
    cit = citation_scores(cited, gold_chunks)
    ceiling = citation_scores(in_prompt, gold_chunks)["citation_recall"]
    return Judged(
        qtype=qtype,
        status=status,
        em=exact_match(ans, gold_answer),
        f1=f1_score(ans, gold_answer),
        abstained=is_abstention(ans),
        n_citations=len(set(cited)),
        citation_precision=cit["citation_precision"],
        citation_recall=cit["citation_recall"],
        gold_in_prompt_recall=ceiling,
    )


def _mean(values: Iterable[float | None]) -> float | None:
    vals = [v for v in values if v is not None]
    return round(statistics.fmean(vals), 6) if vals else None


def aggregate_group(items: Sequence[Judged]) -> dict[str, Any]:
    """Means over a group. EM/F1/citation recall are over every compliant answer, and a
    non-compliant one counts as 0 for EM/F1 ("over attempted"), both reported.
    Citation precision is over answers with at least one citation; HHEM over answers
    that are not abstentions (an abstention claims nothing to check)."""
    n = len(items)
    answered = [j for j in items if j.status == "answered"]
    non_compliant = [j for j in items if j.status in NON_COMPLIANT]
    infra = [j for j in items if j.status != "answered" and j.status not in NON_COMPLIANT]
    attempted = len(answered) + len(non_compliant)
    em_sum = sum(j.em or 0.0 for j in answered)
    f1_sum = sum(j.f1 or 0.0 for j in answered)
    claims = [j for j in answered if not j.abstained]
    return {
        "n": n,
        "n_answered": len(answered),
        "n_invalid_output": sum(1 for j in items if j.status == "invalid_output"),
        "n_truncated": sum(1 for j in items if j.status == "truncated"),
        "n_infrastructure_errors": len(infra),
        "compliance_rate": round(len(answered) / attempted, 6) if attempted else None,
        "em": round(em_sum / attempted, 6) if attempted else None,
        "f1": round(f1_sum / attempted, 6) if attempted else None,
        "em_answered": _mean(j.em for j in answered),
        "f1_answered": _mean(j.f1 for j in answered),
        "abstention_rate": round(sum(j.abstained for j in answered) / len(answered), 6)
        if answered
        else None,
        "cited_any_rate": round(sum(j.n_citations > 0 for j in answered) / len(answered), 6)
        if answered
        else None,
        "citation_precision": _mean(j.citation_precision for j in answered),
        "citation_recall": _mean(j.citation_recall for j in answered),
        "gold_in_prompt_recall": _mean(j.gold_in_prompt_recall for j in answered),
        "hhem": _mean(j.hhem for j in claims),
        "hhem_all": _mean(j.hhem_all for j in claims),
        "hhem_n": sum(1 for j in claims if j.hhem is not None),
        "hhem_ge_0_5_rate": _mean(
            (1.0 if j.hhem >= 0.5 else 0.0) for j in claims if j.hhem is not None
        ),
    }


def aggregate(items: Sequence[Judged]) -> dict[str, Any]:
    out: dict[str, Any] = {"overall": aggregate_group(items)}
    for qtype in ("bridge", "comparison"):
        group = [j for j in items if j.qtype == qtype]
        if group:
            out[qtype] = aggregate_group(group)
    return out
