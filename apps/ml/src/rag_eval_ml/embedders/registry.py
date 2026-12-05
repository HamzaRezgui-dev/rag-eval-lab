"""Embedder registry (plan.md section 7, `embedder` table).

One entry per embedder id. The same spec drives ingest-time and query-time embedding,
so prefixes, pooling, normalization and truncation cannot drift between the two
(ADR-002). The `embedder` table row is written from this spec and must never change for
an id: a new revision or runtime is a new id.
"""

from __future__ import annotations

from dataclasses import asdict, dataclass
from typing import Any

from rag_eval_ml.pins import BGE_SMALL, GRANITE_EMBED_SMALL_R2, PinnedRepo

# Document text that gets embedded (ADR-007: whole paragraph, title-prefixed).
PREPROCESSING_VERSION = "doc-v1: '{title}. {text}'; query-v1: normalize_query + prefix"


def document_text(title: str, text: str) -> str:
    return f"{title}. {text}"


@dataclass(frozen=True)
class EmbedderSpec:
    id: str  # stable registry id, also the partial-index predicate
    alias: str  # config name: dense:<alias>
    pins: PinnedRepo
    dims: int
    query_prefix: str
    doc_prefix: str
    normalize: bool
    max_tokens: int
    pooling: str  # "cls"
    runtime: str  # "onnx-fp32" | "torch-fp32"
    artifact: str  # model file inside the pinned repo
    live_available: bool  # served by ml-serve on the VPS (ADR-027)

    @property
    def hf_repo(self) -> str:
        return self.pins.repo

    @property
    def hf_revision(self) -> str:
        return self.pins.revision

    @property
    def artifact_sha256(self) -> str:
        return self.pins.file(self.artifact).sha256

    def registry_row(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "hf_repo": self.hf_repo,
            "hf_revision": self.hf_revision,
            "dims": self.dims,
            "query_prefix": self.query_prefix,
            "doc_prefix": self.doc_prefix,
            "normalize": self.normalize,
            "max_tokens": self.max_tokens,
            "pooling": self.pooling,
            "runtime": self.runtime,
            "artifact": self.artifact,
            "artifact_sha256": self.artifact_sha256,
        }

    def revision_info(self) -> dict[str, Any]:
        return {
            "hf_repo": self.hf_repo,
            "hf_revision": self.hf_revision,
            "artifact": self.artifact,
            "artifact_sha256": self.artifact_sha256,
            "runtime": self.runtime,
        }

    def as_dict(self) -> dict[str, Any]:
        d = asdict(self)
        d.pop("pins")
        return d


BGE = EmbedderSpec(
    id="bge-small-en-v1.5",
    alias="bge",
    pins=BGE_SMALL,
    dims=384,
    query_prefix="Represent this sentence for searching relevant passages: ",
    doc_prefix="",
    normalize=True,
    max_tokens=512,
    pooling="cls",
    runtime="onnx-fp32",
    artifact="onnx/model.onnx",
    live_available=True,
)

GRANITE = EmbedderSpec(
    id="granite-embedding-small-english-r2",
    alias="granite",
    pins=GRANITE_EMBED_SMALL_R2,
    dims=384,
    query_prefix="",
    doc_prefix="",
    # The model has no Normalize module; vectors are L2-normalized here so cosine and
    # inner product agree, as for bge.
    normalize=True,
    max_tokens=8192,
    pooling="cls",
    runtime="torch-fp32",
    artifact="model.safetensors",
    live_available=False,
)

REGISTRY: dict[str, EmbedderSpec] = {s.alias: s for s in (BGE, GRANITE)}
BY_ID: dict[str, EmbedderSpec] = {s.id: s for s in (BGE, GRANITE)}


def get_spec(alias_or_id: str) -> EmbedderSpec:
    if alias_or_id in REGISTRY:
        return REGISTRY[alias_or_id]
    if alias_or_id in BY_ID:
        return BY_ID[alias_or_id]
    raise KeyError(f"unknown embedder {alias_or_id!r}; known: {sorted(REGISTRY)}")
