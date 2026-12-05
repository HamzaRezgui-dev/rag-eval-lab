"""Embedder interface shared by the ONNX (bge) and torch (granite) runtimes."""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any, Protocol

import numpy as np

from rag_eval_ml.embedders.registry import EmbedderSpec


class Embedder(Protocol):
    spec: EmbedderSpec
    threads: int

    def embed_documents(self, texts: Sequence[str]) -> np.ndarray:
        """float32 (n, dims); the doc prefix is added here."""
        ...

    def embed_queries(self, texts: Sequence[str]) -> np.ndarray:
        """float32 (n, dims); the query prefix is added here."""
        ...

    def count_tokens(self, texts: Sequence[str]) -> list[int]:
        """Tokens per text with special tokens, before truncation."""
        ...


def as_array(vec: Any) -> np.ndarray:
    """pgvector-python loads `Vector` objects; everything here works on float32 arrays."""
    if hasattr(vec, "to_numpy"):
        vec = vec.to_numpy()
    return np.asarray(vec, dtype=np.float32)


def l2_normalize(x: np.ndarray) -> np.ndarray:
    norms = np.linalg.norm(x, axis=1, keepdims=True)
    norms[norms == 0] = 1.0
    return (x / norms).astype(np.float32, copy=False)
