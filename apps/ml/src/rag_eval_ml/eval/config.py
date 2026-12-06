"""Retrieval eval configs: JSON files in eval/configs, validated at load (pydantic).

config_hash = sha256 of the canonical JSON (sorted keys, no whitespace) of every field
except `description`, so a comment change does not create a new config.
"""

from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from rag_eval_ml.eval.metrics import DEFAULT_KS


class RetrievalConfig(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    name: str = Field(pattern=r"^[a-z0-9:_-]{1,40}$")  # e.g. "fts", "dense:bge"
    description: str = ""
    retriever: Literal["fts", "dense"]
    embedder: str | None = None  # registry alias, dense only
    search_mode: Literal["fts", "exact", "hnsw"]
    ef_search: int | None = Field(default=None, ge=1, le=1000)
    depth: int = Field(default=100, ge=1, le=1000)
    ks: tuple[int, ...] = DEFAULT_KS
    store_top: int = Field(default=20, ge=1, le=100)
    max_lexemes: int = Field(default=32, ge=1, le=64)

    @model_validator(mode="after")
    def _consistent(self) -> RetrievalConfig:
        if self.retriever == "fts":
            if self.search_mode != "fts" or self.embedder is not None:
                raise ValueError("fts configs use search_mode 'fts' and no embedder")
        else:
            if self.embedder is None or self.search_mode == "fts":
                raise ValueError("dense configs need an embedder and search_mode exact|hnsw")
        if self.search_mode == "hnsw" and (self.ef_search is None or self.ef_search < self.depth):
            raise ValueError("hnsw needs ef_search >= depth (pgvector returns at most ef_search)")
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
        return d

    @property
    def config_hash(self) -> str:
        blob = json.dumps(self.canonical(), sort_keys=True, separators=(",", ":"))
        return hashlib.sha256(blob.encode()).hexdigest()


def configs_dir() -> Path:
    return Path(os.environ.get("EVAL_DIR", "/app/eval")) / "configs"


def load_config(name_or_path: str) -> RetrievalConfig:
    """A path to a JSON file, or a file stem in eval/configs (e.g. 'dense-bge-hnsw')."""
    path = Path(name_or_path)
    if not path.suffix:
        path = configs_dir() / f"{name_or_path}.json"
    return RetrievalConfig.model_validate_json(path.read_text(encoding="utf-8"))
