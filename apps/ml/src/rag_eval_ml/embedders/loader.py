"""Pick the runtime the registry names: ONNX for bge, torch for granite (ml-cli only)."""

from __future__ import annotations

from pathlib import Path

from rag_eval_ml.embedders.base import Embedder
from rag_eval_ml.embedders.registry import EmbedderSpec


def load_embedder(cache: Path, spec: EmbedderSpec, threads: int) -> Embedder:
    if spec.runtime == "onnx-fp32":
        from rag_eval_ml.embedders.onnx_embedder import OnnxEmbedder

        return OnnxEmbedder(cache, spec, threads)
    if spec.runtime == "torch-fp32":
        from rag_eval_ml.embedders.torch_embedder import TorchEmbedder

        return TorchEmbedder(cache, spec, threads)
    raise ValueError(f"unknown runtime {spec.runtime!r}")
