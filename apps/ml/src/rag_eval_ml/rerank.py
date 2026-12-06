"""Cross-encoder reranker for the offline `hybrid_rerank` config (ml-cli only, ADR-027).

granite-embedding-reranker-english-r2 (Apache-2.0, 149M parameters,
ModernBertForSequenceClassification, one logit per pair), pinned by commit and sha256
(pins.GRANITE_RERANKER_R2). Loaded like the granite embedder (threat model SC-4, SC-5):
the snapshot is verified strictly first (every pinned file's size and sha256, and no
file that is not pinned), then transformers loads it from that directory only
(`local_files_only`, offline), from model.safetensors (`use_safetensors=True`, no pickle),
with `trust_remote_code=False`. torch is imported here only, so ml-serve (no torch in its
image or lock) can never load it.

Scores are the raw logits: the model card's sentence-transformers config applies a
sigmoid, which is monotonic, so the order is the same. Pairs are (query, passage) with
the passage embedded the same way as for the dense retriever ("title. paragraph");
the query is the normalized question without any prefix.

Throughput (lessons.md, M3): a cross-encoder runs the whole 149M-parameter model once
per pair, so CPU cost grows with pair length. Pairs are tokenized once, truncated to
MAX_LENGTH tokens (passage side only), ordered by (token length, input position) and cut
into batches bounded by count and by padded tokens, like the embedding pipeline; scores
are returned in input order. The first version padded batches of 16 pairs in rank order
to the longest pair (up to 1,124 tokens) and ran at 2.1 pairs/s on 16 threads.
Deterministic: the same pairs always form the same batches.
"""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any

from rag_eval_ml import hub
from rag_eval_ml.pins import GRANITE_RERANKER_R2, PinnedRepo

RERANKER_ALIASES: dict[str, PinnedRepo] = {"granite-reranker": GRANITE_RERANKER_R2}
DEFAULT_BATCH = 16
# Pair length cap (query + "title. paragraph"). dev2000 pairs: p50 about 200, mean 245
# tokens; bge's p99 for passages alone is 355 (ingest report), so 512 cuts only the
# longest few passages, at their end.
MAX_LENGTH = 512
MAX_BATCH_TOKENS = 4096


class CrossEncoderReranker:
    def __init__(
        self,
        cache: Path,
        pins: PinnedRepo = GRANITE_RERANKER_R2,
        threads: int = 1,
        batch_size: int = DEFAULT_BATCH,
        max_length: int = MAX_LENGTH,
        max_batch_tokens: int = MAX_BATCH_TOKENS,
    ):
        os.environ.setdefault("HF_HUB_OFFLINE", "1")
        os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
        import torch
        from transformers import AutoModelForSequenceClassification, AutoTokenizer

        self.threads = threads
        self.batch_size = batch_size
        self.max_batch_tokens = max_batch_tokens
        torch.set_num_threads(threads)
        model_dir = hub.verify_repo(cache, pins)  # strict: pinned files only
        self._torch = torch
        self._tok = AutoTokenizer.from_pretrained(
            str(model_dir), local_files_only=True, trust_remote_code=False
        )
        self._model = AutoModelForSequenceClassification.from_pretrained(
            str(model_dir),
            local_files_only=True,
            trust_remote_code=False,
            use_safetensors=True,
            dtype=torch.float32,
        ).eval()
        if self._model.config.num_labels != 1:
            raise ValueError("expected a single-logit cross-encoder")
        self.max_length = min(max_length, int(self._tok.model_max_length))
        self.revision_info: dict[str, Any] = {
            "hf_repo": pins.repo,
            "hf_revision": pins.revision,
            "artifact": "model.safetensors",
            "artifact_sha256": pins.file("model.safetensors").sha256,
            "runtime": "torch-fp32",
            "max_length": self.max_length,
            "batch_size": batch_size,
            "max_batch_tokens": max_batch_tokens,
            "batching": "sorted by token length, bounded by count and padded tokens",
        }

    def score(self, query: str, passages: list[str]) -> list[float]:
        from rag_eval_ml.embed import token_budget_batches

        if not passages:
            return []
        torch = self._torch
        enc = self._tok(
            [query] * len(passages),
            passages,
            truncation="only_second",
            max_length=self.max_length,
        )
        lengths = [len(ids) for ids in enc["input_ids"]]
        order = sorted(range(len(passages)), key=lambda i: (lengths[i], i))
        batches = token_budget_batches(
            order, [lengths[i] for i in order], self.batch_size, self.max_batch_tokens
        )
        out = [0.0] * len(passages)
        with torch.inference_mode():
            for batch in batches:
                features = [{k: enc[k][i] for k in enc} for i in batch]
                padded = self._tok.pad(features, return_tensors="pt")
                logits = self._model(**padded).logits.view(-1).float()
                for i, v in zip(batch, logits, strict=True):
                    out[i] = float(v)
        return out


def load_reranker(cache: Path, alias: str, threads: int) -> CrossEncoderReranker:
    if alias not in RERANKER_ALIASES:
        raise KeyError(f"unknown reranker {alias!r}; known: {sorted(RERANKER_ALIASES)}")
    return CrossEncoderReranker(cache, RERANKER_ALIASES[alias], threads)
