"""bge-small-en-v1.5 on ONNX Runtime fp32 (ADR-027): no torch.

Used by ingest (document vectors), by the eval (question vectors) and, from M3, by
ml-serve for live queries: one implementation, one model file (`onnx/model.onnx` at the
pinned revision, sha256-checked before the session is created).

Pipeline, matching the sentence-transformers modules of the model (Transformer ->
CLS pooling -> Normalize): HF `tokenizers` with the repo's tokenizer.json, truncation at
512 tokens, padding to the longest text of the batch; CLS vector of
`last_hidden_state`; L2 normalization in numpy.
"""

from __future__ import annotations

from collections.abc import Sequence
from pathlib import Path

import numpy as np

from rag_eval_ml import hub
from rag_eval_ml.embedders.base import l2_normalize
from rag_eval_ml.embedders.registry import BGE, EmbedderSpec


class OnnxEmbedder:
    def __init__(self, cache: Path, spec: EmbedderSpec = BGE, threads: int = 1):
        import onnxruntime as ort
        from tokenizers import Tokenizer

        if spec.runtime != "onnx-fp32":
            raise ValueError(f"{spec.id} is not an ONNX embedder")
        self.spec = spec
        self.threads = threads
        model_path = hub.verified_path(cache, spec.pins, spec.artifact)
        tok_path = hub.verified_path(cache, spec.pins, "tokenizer.json")

        self._tok = Tokenizer.from_file(str(tok_path))
        self._tok.no_padding()
        self._tok.no_truncation()
        self._count_tok = Tokenizer.from_file(str(tok_path))
        self._count_tok.no_padding()
        self._count_tok.no_truncation()
        pad_id = self._tok.token_to_id("[PAD]")
        self._tok.enable_truncation(max_length=spec.max_tokens)
        self._tok.enable_padding(pad_id=pad_id, pad_token="[PAD]")  # noqa: S106 (token, not a secret)

        # ORT 1.32 ships a telemetry component (it logs "Failed to persist telemetry
        # device ID" at import in a read-only container). Turned off explicitly; the
        # serving and ml-cli containers also have no egress (threat-model SC-11).
        ort.disable_telemetry_events()
        so = ort.SessionOptions()
        so.intra_op_num_threads = threads
        so.inter_op_num_threads = 1
        so.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
        so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        so.log_severity_level = 3
        self._session = ort.InferenceSession(
            str(model_path), sess_options=so, providers=["CPUExecutionProvider"]
        )
        self._inputs = {i.name for i in self._session.get_inputs()}

    def _encode(self, texts: Sequence[str]) -> np.ndarray:
        if not texts:
            return np.zeros((0, self.spec.dims), dtype=np.float32)
        enc = self._tok.encode_batch(list(texts), add_special_tokens=True)
        ids = np.asarray([e.ids for e in enc], dtype=np.int64)
        mask = np.asarray([e.attention_mask for e in enc], dtype=np.int64)
        feeds = {"input_ids": ids, "attention_mask": mask}
        if "token_type_ids" in self._inputs:
            feeds["token_type_ids"] = np.zeros_like(ids)
        hidden = self._session.run(None, feeds)[0]  # (n, seq, dims) last_hidden_state
        vecs = np.ascontiguousarray(hidden[:, 0, :], dtype=np.float32)  # CLS pooling
        return l2_normalize(vecs) if self.spec.normalize else vecs

    def embed_documents(self, texts: Sequence[str]) -> np.ndarray:
        return self._encode([self.spec.doc_prefix + t for t in texts])

    def embed_queries(self, texts: Sequence[str]) -> np.ndarray:
        return self._encode([self.spec.query_prefix + t for t in texts])

    def count_tokens(self, texts: Sequence[str]) -> list[int]:
        return [len(e.ids) for e in self._count_tok.encode_batch(list(texts))]
