"""Shared M2 integration helpers: a deterministic synthetic embedder and ops connections.

The embedder is a hashed bag of words (each word -> a fixed random vector, a text is
their sum, L2-normalized), so the integration tests need no model files and still get a
meaningful, deterministic retrieval signal. Real models are covered by the parity test
(tests/cli) and the recorded runs.
"""

from __future__ import annotations

import hashlib
import re
from dataclasses import replace

import numpy as np
import psycopg
from pgvector.psycopg import register_vector

from rag_eval_ml.embedders.base import l2_normalize
from rag_eval_ml.embedders.registry import EmbedderSpec
from rag_eval_ml.pins import PinnedFile, PinnedRepo

from .conftest import connect

SYNTH_PINS = PinnedRepo(
    repo="test/synthetic-bow",
    repo_type="model",
    revision="0" * 40,
    license_spdx="MIT",
    files=(PinnedFile("synthetic", 1, "0" * 64),),
)
SYNTH = EmbedderSpec(
    id="synthetic-bow-384",
    alias="synthetic",
    pins=SYNTH_PINS,
    dims=384,
    query_prefix="",
    doc_prefix="",
    normalize=True,
    max_tokens=512,
    pooling="none",
    runtime="synthetic",
    artifact="synthetic",
    live_available=False,
)
_WORD = re.compile(r"[a-z0-9]+")


def synth_spec(embedder_id: str, **changes) -> EmbedderSpec:
    """Another synthetic embedder id (same vectors), e.g. for pipeline tests."""
    return replace(SYNTH, id=embedder_id, alias=embedder_id, **changes)


class SyntheticEmbedder:
    """Deterministic: each word maps to a fixed random vector; a text is their sum.

    Records every call so tests can check batch composition. `fail_after_batches`
    raises on the (n+1)-th document batch (a simulated crash)."""

    spec = SYNTH
    threads = 1

    def __init__(self, fail_after_batches: int | None = None, spec: EmbedderSpec | None = None):
        if spec is not None:
            self.spec = spec
        self.calls = 0
        self.fail_after = fail_after_batches
        self.doc_batches: list[list[str]] = []
        self.query_batches: list[list[str]] = []
        self._cache: dict[str, np.ndarray] = {}

    def _word(self, w: str) -> np.ndarray:
        if w not in self._cache:
            seed = int.from_bytes(hashlib.sha256(w.encode()).digest()[:8], "little")
            self._cache[w] = np.random.default_rng(seed).standard_normal(384).astype(np.float32)
        return self._cache[w]

    def _embed(self, texts):
        out = np.zeros((len(texts), 384), dtype=np.float32)
        for i, t in enumerate(texts):
            for w in _WORD.findall(t.lower()):
                out[i] += self._word(w)
        return l2_normalize(out)

    def embed_documents(self, texts):
        self.calls += 1
        if self.fail_after is not None and self.calls > self.fail_after:
            raise RuntimeError("simulated crash")
        self.doc_batches.append(list(texts))
        return self._embed(texts)

    def embed_queries(self, texts):
        self.query_batches.append(list(texts))
        return self._embed(texts)

    def count_tokens(self, texts):
        return [len(_WORD.findall(t.lower())) + 2 for t in texts]


def ops_vec_conn(autocommit: bool = False) -> psycopg.Connection:
    conn = connect("ops", autocommit=autocommit)
    register_vector(conn)
    return conn


def ci_corpus_id(conn) -> int:
    return conn.execute("SELECT id FROM corpus WHERE subset = 'ci'").fetchone()[0]


def drop_embedder(conn: psycopg.Connection, embedder_id: str) -> None:
    """Remove the vectors, set and index of a test embedder (ops; autocommit=False). The index goes
    through the SECURITY DEFINER function, the only DDL ops has."""
    conn.rollback()
    if conn.execute("SELECT 1 FROM embedder WHERE id = %s", (embedder_id,)).fetchone():
        conn.execute("SELECT drop_embedding_index(%s)", (embedder_id,))
    for table in ("question_embedding", "chunk_embedding"):
        conn.execute(f"DELETE FROM {table} WHERE embedder_id = %s", (embedder_id,))
    conn.execute("DELETE FROM embedding_set WHERE embedder_id = %s", (embedder_id,))
    # The embedder row stays: the registry is append-only for ops (an id never changes
    # meaning), so a test embedder is reused with the same spec, never redefined.
    conn.commit()


def hnsw_index_name(embedder_id: str) -> str:
    """Same rule as rag.embedding_index_name (migration 20261206100000)."""
    import hashlib

    return "chunk_embedding_hnsw_" + hashlib.md5(embedder_id.encode()).hexdigest()[:24]  # noqa: S324 (a name, not security)
