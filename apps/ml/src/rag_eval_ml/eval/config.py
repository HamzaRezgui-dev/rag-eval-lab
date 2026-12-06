"""Retrieval eval configs: JSON files in eval/configs, validated at load (pydantic).

config_hash = sha256 of the canonical JSON (sorted keys, no whitespace) of every field
except `description`, so a comment change does not create a new config. Fields added in
M3 (rrf_k, candidates, rerank) are left out of the canonical form when unset, so the
hashes of the M2 configs (fts, dense) did not change (tested against the stored runs).

Retrievers:
- fts: Postgres FTS (search_mode "fts").
- dense: one embedder, exact scan or HNSW (ef_search >= depth).
- hybrid: RRF over the FTS and dense top `candidates` (ADR-009); dense side exact or
  HNSW (ef_search >= candidates). Optional `rerank`: the first top_n fused results are
  reordered by a cross-encoder (ml-cli only, ADR-027).
"""

from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from rag_eval_ml.eval.metrics import DEFAULT_KS

M3_OPTIONAL_FIELDS = ("rrf_k", "candidates", "rerank")


class RerankConfig(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    model: Literal["granite-reranker"]
    top_n: int = Field(ge=1, le=100)


class RetrievalConfig(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    name: str = Field(pattern=r"^[a-z0-9:_-]{1,40}$")  # e.g. "fts", "dense:bge"
    description: str = ""
    retriever: Literal["fts", "dense", "hybrid"]
    embedder: str | None = None  # registry alias, dense and hybrid
    search_mode: Literal["fts", "exact", "hnsw"]
    ef_search: int | None = Field(default=None, ge=1, le=1000)
    depth: int = Field(default=100, ge=1, le=1000)
    ks: tuple[int, ...] = DEFAULT_KS
    store_top: int = Field(default=20, ge=1, le=100)
    max_lexemes: int = Field(default=32, ge=1, le=64)
    rrf_k: int | None = Field(default=None, ge=1, le=1000)  # hybrid only
    candidates: int | None = Field(default=None, ge=1, le=100)  # hybrid: per retriever
    rerank: RerankConfig | None = None  # hybrid only, offline (ml-cli)

    @model_validator(mode="after")
    def _consistent(self) -> RetrievalConfig:
        if self.retriever == "fts":
            if self.search_mode != "fts" or self.embedder is not None:
                raise ValueError("fts configs use search_mode 'fts' and no embedder")
        else:
            if self.embedder is None or self.search_mode == "fts":
                raise ValueError(f"{self.retriever} configs need an embedder and exact|hnsw")
        if self.retriever == "hybrid":
            if self.rrf_k is None or self.candidates is None:
                raise ValueError("hybrid configs need rrf_k and candidates")
            if self.depth > 2 * self.candidates:
                raise ValueError("hybrid depth cannot exceed 2 x candidates (the fused list)")
            if self.rerank is not None and self.rerank.top_n > self.depth:
                raise ValueError("rerank top_n must not exceed depth")
        elif self.rrf_k is not None or self.candidates is not None or self.rerank is not None:
            raise ValueError("rrf_k, candidates and rerank apply to hybrid only")
        # pgvector returns at most ef_search rows from an index scan.
        needed = self.candidates if self.retriever == "hybrid" else self.depth
        if self.search_mode == "hnsw" and (self.ef_search is None or self.ef_search < needed):
            raise ValueError("hnsw needs ef_search >= depth (dense) or >= candidates (hybrid)")
        if self.search_mode != "hnsw" and self.ef_search is not None:
            raise ValueError("ef_search only applies to hnsw")
        if not self.ks or min(self.ks) < 1 or list(self.ks) != sorted(set(self.ks)):
            raise ValueError("ks must be non-empty, >= 1, unique and sorted ascending")
        if max(self.ks) > self.depth or self.store_top > self.depth:
            raise ValueError("ks and store_top must not exceed depth")
        return self

    def canonical(self) -> dict:
        d = self.model_dump(mode="json")
        d.pop("description")
        for key in M3_OPTIONAL_FIELDS:
            if d[key] is None:
                d.pop(key)
        return d

    @property
    def live_equivalent(self) -> bool:
        """Served live by ml-serve (fts, dense:bge, hybrid with bge, no reranker)."""
        if self.rerank is not None:
            return False
        if self.embedder is None:
            return True
        from rag_eval_ml.embedders.registry import get_spec

        return get_spec(self.embedder).live_available

    @property
    def config_hash(self) -> str:
        blob = json.dumps(self.canonical(), sort_keys=True, separators=(",", ":"))
        return hashlib.sha256(blob.encode()).hexdigest()


def configs_dir() -> Path:
    """$EVAL_DIR/configs; else the checkout's eval/configs; else the image's /app/eval."""
    env = os.environ.get("EVAL_DIR")
    if env:
        return Path(env) / "configs"
    for parent in Path(__file__).resolve().parents:
        if (parent / "eval" / "configs").is_dir():
            return parent / "eval" / "configs"
    return Path("/app/eval/configs")


def load_config(name_or_path: str) -> RetrievalConfig:
    """A path to a JSON file, or a file stem in eval/configs (e.g. 'dense-bge-hnsw')."""
    path = Path(name_or_path)
    if not path.suffix:
        path = configs_dir() / f"{name_or_path}.json"
    return RetrievalConfig.model_validate_json(path.read_text(encoding="utf-8"))
