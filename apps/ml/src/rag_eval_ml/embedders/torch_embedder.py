"""sentence-transformers on PyTorch CPU, fp32 (ml-cli only, never in ml-serve; ADR-027).

Used for granite-embedding-small-english-r2 and as the reference side of the bge
ONNX parity test. Loads from the verified local snapshot only (`local_files_only`,
`HF_HUB_OFFLINE`), from `model.safetensors` (`use_safetensors=True`; no `.bin` file is
pinned, so no pickle is ever loaded; threat model SC-5), with no remote code.
"""

from __future__ import annotations

import os
from collections.abc import Sequence
from pathlib import Path

import numpy as np

from rag_eval_ml import hub
from rag_eval_ml.embedders.base import l2_normalize
from rag_eval_ml.embedders.registry import EmbedderSpec


class TorchEmbedder:
    def __init__(self, cache: Path, spec: EmbedderSpec, threads: int = 1):
        os.environ.setdefault("HF_HUB_OFFLINE", "1")
        os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
        import torch
        from sentence_transformers import SentenceTransformer

        self.spec = spec
        self.threads = threads
        torch.set_num_threads(threads)
        model_dir = hub.verify_repo(cache, spec.pins)
        self._model = SentenceTransformer(
            str(model_dir),
            device="cpu",
            local_files_only=True,
            trust_remote_code=False,
            model_kwargs={"use_safetensors": True, "dtype": torch.float32},
        )
        self._model.max_seq_length = spec.max_tokens
        self._model.eval()
        self._tokenizer = self._model.tokenizer

    def _encode(self, texts: Sequence[str]) -> np.ndarray:
        if not texts:
            return np.zeros((0, self.spec.dims), dtype=np.float32)
        vecs = self._model.encode(
            list(texts),
            batch_size=max(1, len(texts)),
            convert_to_numpy=True,
            normalize_embeddings=False,
            show_progress_bar=False,
        ).astype(np.float32, copy=False)
        return l2_normalize(vecs) if self.spec.normalize else vecs

    def embed_documents(self, texts: Sequence[str]) -> np.ndarray:
        return self._encode([self.spec.doc_prefix + t for t in texts])

    def embed_queries(self, texts: Sequence[str]) -> np.ndarray:
        return self._encode([self.spec.query_prefix + t for t in texts])

    def count_tokens(self, texts: Sequence[str]) -> list[int]:
        out = self._tokenizer(list(texts), add_special_tokens=True, truncation=False)
        return [len(ids) for ids in out["input_ids"]]
