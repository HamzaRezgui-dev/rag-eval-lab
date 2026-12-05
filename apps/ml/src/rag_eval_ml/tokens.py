"""Token counts per chunk, measured at ingest (plan.md section 9, system-design 5.2).

All three tokenizers run through the HF `tokenizers` library from pinned, verified
tokenizer.json files (no torch):
- bge-small-en-v1.5 (stored in chunk.n_tokens_embedder; 512 is its truncation point),
- granite-embedding-small-english-r2 (report only; 8192),
- the generator granite-4.0-micro (stored in chunk.n_tokens_gen; sizes LLM prompts).
"""

from __future__ import annotations

import statistics
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from rag_eval_ml import hub
from rag_eval_ml.embedders.registry import BGE, GRANITE
from rag_eval_ml.pins import GRANITE_GEN_TOKENIZER

# ADR-026: each passage in a prompt is capped at 256 generator tokens.
GEN_PASSAGE_CAP = 256


@dataclass(frozen=True)
class TokenCounts:
    bge: list[int]
    granite: list[int]
    gen: list[int]


class TokenCounter:
    def __init__(self, cache: Path):
        from tokenizers import Tokenizer

        def load(repo, special: bool):
            tok = Tokenizer.from_file(str(hub.verified_path(cache, repo, "tokenizer.json")))
            tok.no_padding()
            tok.no_truncation()
            return tok, special

        self._toks = {
            "bge": load(BGE.pins, True),
            "granite": load(GRANITE.pins, True),
            "gen": load(GRANITE_GEN_TOKENIZER, False),
        }
        self.revisions = {
            "bge": BGE.pins.revision,
            "granite": GRANITE.pins.revision,
            "gen": GRANITE_GEN_TOKENIZER.revision,
        }

    def count(self, texts: Sequence[str]) -> TokenCounts:
        out = {}
        for name, (tok, special) in self._toks.items():
            enc = tok.encode_batch(list(texts), add_special_tokens=special)
            out[name] = [len(e.ids) for e in enc]
        return TokenCounts(**out)


def distribution(values: Sequence[int]) -> dict[str, Any]:
    if not values:
        return {"n": 0}
    s = sorted(values)

    def pct(p: float) -> int:
        return s[min(len(s) - 1, round(p * (len(s) - 1)))]

    return {
        "n": len(s),
        "min": s[0],
        "p50": pct(0.50),
        "p90": pct(0.90),
        "p99": pct(0.99),
        "max": s[-1],
        "mean": round(statistics.fmean(s), 1),
    }


def token_report(counts: TokenCounts) -> dict[str, Any]:
    return {
        "bge": {
            **distribution(counts.bge),
            "max_tokens": BGE.max_tokens,
            "truncated": sum(1 for n in counts.bge if n > BGE.max_tokens),
        },
        "granite": {
            **distribution(counts.granite),
            "max_tokens": GRANITE.max_tokens,
            "truncated": sum(1 for n in counts.granite if n > GRANITE.max_tokens),
        },
        "gen": {
            **distribution(counts.gen),
            "passage_cap": GEN_PASSAGE_CAP,
            "over_passage_cap": sum(1 for n in counts.gen if n > GEN_PASSAGE_CAP),
        },
    }
