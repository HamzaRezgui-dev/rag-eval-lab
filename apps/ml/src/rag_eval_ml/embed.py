"""Embed a corpus and its questions with one embedder, then build its HNSW index.

Runs as `ops` (ml-cli). Idempotent and resumable (system-design 6.3):
- the embedder row is written from the registry and must match it exactly;
- one embedding_set per (corpus, embedder); `ready` means there is nothing to do;
- documents are processed in a fixed order (token length, then chunk id) cut into
  batches bounded by count and by padded tokens, one transaction per batch. A batch is
  all-or-nothing, so a re-run after a crash skips finished batches and recomputes the
  others with the same composition.
  Same composition matters: padding to the batch's longest text changes matrix shapes,
  and with them the last bits of the result;
- question vectors are computed one at a time, exactly like a live query (batch of 1);
- hashes are computed from the vectors read back from Postgres (what is served is what
  is hashed), then the partial HNSW index is built after the bulk load.
"""

from __future__ import annotations

import hashlib
import json
import logging
import time
import uuid
from collections.abc import Sequence
from typing import Any

import numpy as np
from psycopg import Connection
from psycopg.types.json import Jsonb

from rag_eval_ml.embedders.base import Embedder, as_array
from rag_eval_ml.embedders.registry import PREPROCESSING_VERSION, EmbedderSpec, document_text
from rag_eval_ml.text import normalize_query

log = logging.getLogger("rag_eval_ml.embed")

# Eval questions go through the live normalization, without the live length cap (the
# cap is an input guard for visitors, not part of the text processing).
EVAL_QUERY_MAX_CHARS = 10_000


def eval_query_text(text: str) -> str:
    return normalize_query(text, max_chars=EVAL_QUERY_MAX_CHARS, max_bytes=4 * EVAL_QUERY_MAX_CHARS)


INSERT_EMBEDDER_SQL = """
INSERT INTO embedder (id, hf_repo, hf_revision, dims, query_prefix, doc_prefix, normalize,
                      max_tokens, pooling, runtime, artifact, artifact_sha256)
VALUES (%(id)s, %(hf_repo)s, %(hf_revision)s, %(dims)s, %(query_prefix)s, %(doc_prefix)s,
        %(normalize)s, %(max_tokens)s, %(pooling)s, %(runtime)s, %(artifact)s,
        %(artifact_sha256)s)
ON CONFLICT (id) DO NOTHING
"""
SELECT_EMBEDDER_SQL = """
SELECT id, hf_repo, hf_revision, dims, query_prefix, doc_prefix, normalize, max_tokens,
       pooling, runtime, artifact, artifact_sha256
FROM embedder WHERE id = %(id)s
"""
UPSERT_SET_SQL = """
INSERT INTO embedding_set (corpus_id, embedder_id, preprocessing_version)
VALUES (%(corpus_id)s, %(embedder_id)s, %(pp)s)
ON CONFLICT (corpus_id, embedder_id) DO NOTHING
"""
SELECT_SET_SQL = """
SELECT id, status, preprocessing_version FROM embedding_set
WHERE corpus_id = %(corpus_id)s AND embedder_id = %(embedder_id)s
"""
CHUNKS_SQL = """
SELECT c.id, c.title, c.text FROM chunk c
WHERE c.corpus_id = %(corpus_id)s
ORDER BY c.id
"""
DONE_CHUNKS_SQL = """
SELECT ce.chunk_id FROM chunk_embedding ce JOIN chunk c ON c.id = ce.chunk_id
WHERE c.corpus_id = %(corpus_id)s AND ce.embedder_id = %(embedder_id)s
"""
QUESTIONS_TODO_SQL = """
SELECT q.id, q.text FROM question q
WHERE q.corpus_id = %(corpus_id)s
  AND NOT EXISTS (SELECT 1 FROM question_embedding qe
                  WHERE qe.question_id = q.id AND qe.embedder_id = %(embedder_id)s)
ORDER BY q.id
"""
CHUNK_VECTORS_SQL = """
SELECT c.uid, ce.embedding FROM chunk_embedding ce JOIN chunk c ON c.id = ce.chunk_id
WHERE c.corpus_id = %(corpus_id)s AND ce.embedder_id = %(embedder_id)s
ORDER BY c.uid
"""
QUESTION_VECTORS_SQL = """
SELECT q.external_id, qe.embedding FROM question_embedding qe JOIN question q
  ON q.id = qe.question_id
WHERE q.corpus_id = %(corpus_id)s AND qe.embedder_id = %(embedder_id)s
ORDER BY q.external_id
"""
SET_STATUS_SQL = """
UPDATE embedding_set SET status = %(status)s, updated_at = now() WHERE id = %(set_id)s
"""
FINISH_HASHES_SQL = """
UPDATE embedding_set
SET n_vectors = %(n_vectors)s, n_question_vectors = %(n_q)s,
    embeddings_hash = %(h)s, question_embeddings_hash = %(qh)s,
    embed_info = embed_info || %(info)s, status = 'indexing', updated_at = now()
WHERE id = %(set_id)s
"""
SET_MWM_SQL = "SELECT set_config('maintenance_work_mem', %(mwm)s::text, false)"
BUILD_SETTINGS_SQL = """
SELECT current_setting('maintenance_work_mem'),
       current_setting('max_parallel_maintenance_workers')::int
"""
BUILD_INDEX_SQL = "SELECT build_embedding_index(%(embedder_id)s, %(m)s, %(efc)s)"
INDEX_SIZE_SQL = "SELECT pg_relation_size(to_regclass('rag.' || %(name)s::text))"
FINISH_INDEX_SQL = """
UPDATE embedding_set SET index_params = %(params)s, status = 'ready', updated_at = now()
WHERE id = %(set_id)s
"""
SET_INFO_SQL = """
SELECT id, status, n_vectors, n_question_vectors, embeddings_hash, question_embeddings_hash,
       index_params, embed_info
FROM embedding_set WHERE id = %(set_id)s
"""


class RegistryMismatchError(Exception):
    """The embedder row in the database differs from the registry spec for that id."""


def register_embedder(conn: Connection, spec: EmbedderSpec) -> None:
    row = spec.registry_row()
    with conn.transaction():
        conn.execute(INSERT_EMBEDDER_SQL, row)
        cur = conn.execute(SELECT_EMBEDDER_SQL, {"id": spec.id})
        names = [d.name for d in cur.description]
        stored = dict(zip(names, cur.fetchone(), strict=True))
    if stored != row:
        diff = {k: (stored[k], row[k]) for k in row if stored[k] != row[k]}
        raise RegistryMismatchError(f"embedder {spec.id} differs from the registry: {diff}")


def vectors_hash(rows: Sequence[tuple[str, Any]]) -> str:
    """sha256 over (key, little-endian float32 bytes) pairs, in the given order."""
    h = hashlib.sha256()
    for key, vec in rows:
        h.update(key.encode())
        h.update(b"\x00")
        h.update(as_array(vec).astype("<f4", copy=False).tobytes())
    return h.hexdigest()


def fixed_batches(ids: Sequence[int], size: int) -> list[list[int]]:
    return [list(ids[i : i + size]) for i in range(0, len(ids), size)]


def token_budget_batches(
    ids: Sequence[int], lengths: Sequence[int], max_batch: int, max_padded_tokens: int
) -> list[list[int]]:
    """Greedy batches in the given order, bounded by count and by padded tokens
    (batch size x longest text). Attention memory grows with batch x length^2, so 64
    texts of 512 tokens were OOM-killed at 3 GB while 64 short texts are cheap
    (lessons.md). Deterministic for a given order and lengths, so a resumed run
    rebuilds exactly the same batches."""
    batches: list[list[int]] = []
    cur: list[int] = []
    cur_max = 0
    for cid, n in zip(ids, lengths, strict=True):
        new_max = max(cur_max, n)
        if cur and (len(cur) >= max_batch or new_max * (len(cur) + 1) > max_padded_tokens):
            batches.append(cur)
            cur, new_max = [], n
        cur.append(cid)
        cur_max = new_max
    if cur:
        batches.append(cur)
    return batches


COPY_CHUNK_VECTORS_SQL = (
    "COPY chunk_embedding (chunk_id, embedder_id, embedding) FROM STDIN (FORMAT BINARY)"
)
COPY_QUESTION_VECTORS_SQL = (
    "COPY question_embedding (question_id, embedder_id, embedding) FROM STDIN (FORMAT BINARY)"
)


def _copy_vectors(conn: Connection, table: str, rows: list[tuple[int, str, np.ndarray]]) -> None:
    with (
        conn.cursor() as cur,
        cur.copy(COPY_CHUNK_VECTORS_SQL if table == "chunk" else COPY_QUESTION_VECTORS_SQL) as copy,
    ):
        copy.set_types(["int8", "text", "vector"])
        for row in rows:
            copy.write_row(row)


def embed_corpus(
    conn: Connection,
    corpus_id: int,
    embedder: Embedder,
    batch_size: int = 64,
    max_batch_tokens: int = 8192,
    build_index: bool = True,
    m: int = 16,
    ef_construction: int = 64,
    maintenance_work_mem: str = "192MB",
) -> dict[str, Any]:
    """conn: ops, autocommit=False, pgvector types registered."""
    spec = embedder.spec
    key = {"corpus_id": corpus_id, "embedder_id": spec.id}
    register_embedder(conn, spec)
    with conn.transaction():
        conn.execute(UPSERT_SET_SQL, {**key, "pp": PREPROCESSING_VERSION})
        set_id, status, pp = conn.execute(SELECT_SET_SQL, key).fetchone()
    conn.commit()
    if pp != PREPROCESSING_VERSION:
        raise RegistryMismatchError(f"embedding set {set_id} uses preprocessing {pp!r}")
    if status == "ready":
        return {**_set_info(conn, set_id), "skipped": "embedding set already ready"}

    chunks = conn.execute(CHUNKS_SQL, key).fetchall()
    done = {r[0] for r in conn.execute(DONE_CHUNKS_SQL, key).fetchall()}
    conn.commit()
    text_by_id = {cid: document_text(title, text) for cid, title, text in chunks}
    ids = [cid for cid, _, _ in chunks]
    n_tokens = embedder.count_tokens([spec.doc_prefix + text_by_id[c] for c in ids])
    truncated = sum(1 for n in n_tokens if n > spec.max_tokens)
    eff = {c: min(n, spec.max_tokens) for c, n in zip(ids, n_tokens, strict=True)}
    order = sorted(ids, key=lambda c: (eff[c], c))  # by length, then chunk id
    batches = token_budget_batches(order, [eff[c] for c in order], batch_size, max_batch_tokens)
    t0 = time.perf_counter()
    n_new = 0
    for i, batch in enumerate(batches):
        if all(cid in done for cid in batch):
            continue
        texts = [text_by_id[cid] for cid in batch]
        vecs = embedder.embed_documents(texts)
        with conn.transaction():
            _copy_vectors(
                conn,
                "chunk",
                [(cid, spec.id, vecs[j]) for j, cid in enumerate(batch) if cid not in done],
            )
        conn.commit()
        n_new += sum(1 for cid in batch if cid not in done)
        if (i + 1) % 100 == 0:
            log.info(json.dumps({"event": "embed_progress", "batches": i + 1, "of": len(batches)}))
    doc_s = time.perf_counter() - t0

    questions = conn.execute(QUESTIONS_TODO_SQL, key).fetchall()
    conn.commit()
    t1 = time.perf_counter()
    pending: list[tuple[int, str, np.ndarray]] = []
    for qid, text in questions:
        vec = embedder.embed_queries([eval_query_text(text)])[0]
        pending.append((qid, spec.id, vec))
        if len(pending) >= 256:
            with conn.transaction():
                _copy_vectors(conn, "question", pending)
            conn.commit()
            pending = []
    if pending:
        with conn.transaction():
            _copy_vectors(conn, "question", pending)
        conn.commit()
    q_s = time.perf_counter() - t1

    chunk_rows = conn.execute(CHUNK_VECTORS_SQL, key).fetchall()
    q_rows = conn.execute(QUESTION_VECTORS_SQL, key).fetchall()
    info = {
        "threads": embedder.threads,
        "batch_size": batch_size,
        "max_batch_tokens": max_batch_tokens,
        "n_batches": len(batches),
        "new_document_vectors": n_new,
        "document_seconds": round(doc_s, 2),
        "documents_per_second": round(n_new / doc_s, 1) if n_new and doc_s else None,
        "new_question_vectors": len(questions),
        "question_seconds": round(q_s, 2),
        "question_ms_mean": round(1000 * q_s / len(questions), 2) if questions else None,
        "truncated_documents": truncated,
    }
    with conn.transaction():
        conn.execute(
            FINISH_HASHES_SQL,
            {
                "n_vectors": len(chunk_rows),
                "n_q": len(q_rows),
                "h": vectors_hash(chunk_rows),
                "qh": vectors_hash(q_rows),
                "info": Jsonb(info),
                "set_id": set_id,
            },
        )
    conn.commit()
    if len(chunk_rows) != len(order):
        raise RuntimeError(f"{len(chunk_rows)} vectors for {len(order)} chunks")
    if build_index:
        build_hnsw(conn, set_id, spec.id, m, ef_construction, maintenance_work_mem)
    return {**_set_info(conn, set_id), "skipped": None}


# maintenance_work_mem values the CLI accepts for an index build. The db container has a
# 768 MB limit with shared_buffers 192 MB; the SECURITY DEFINER build function refuses
# anything above 256MB as well (migration 20261206100000, review item 4).
ALLOWED_MAINTENANCE_WORK_MEM = ("64MB", "128MB", "192MB", "256MB")


class BuildSettingsError(ValueError):
    pass


def build_hnsw(
    conn: Connection,
    set_id: int,
    embedder_id: str,
    m: int = 16,
    ef_construction: int = 64,
    maintenance_work_mem: str = "192MB",
) -> dict[str, Any]:
    """(Re)build the partial HNSW index of one embedder and record time, size and a new
    build_id (the graph differs per build, so eval runs key on it)."""
    if maintenance_work_mem not in ALLOWED_MAINTENANCE_WORK_MEM:
        raise BuildSettingsError(
            f"maintenance_work_mem must be one of {ALLOWED_MAINTENANCE_WORK_MEM}"
        )
    with conn.transaction():
        conn.execute(SET_STATUS_SQL, {"status": "indexing", "set_id": set_id})
    conn.commit()
    conn.execute(SET_MWM_SQL, {"mwm": maintenance_work_mem})
    t0 = time.perf_counter()
    name = conn.execute(
        BUILD_INDEX_SQL, {"embedder_id": embedder_id, "m": m, "efc": ef_construction}
    ).fetchone()[0]
    conn.commit()
    build_ms = round((time.perf_counter() - t0) * 1000)
    size = conn.execute(INDEX_SIZE_SQL, {"name": name}).fetchone()[0]
    mwm_used, workers = conn.execute(BUILD_SETTINGS_SQL).fetchone()
    params = {
        "build_id": uuid.uuid4().hex,
        "index_name": name,
        "m": m,
        "ef_construction": ef_construction,
        "maintenance_work_mem": mwm_used,
        "build_ms": build_ms,
        "index_bytes": size,
        "parallel_maintenance_workers": workers,
    }
    with conn.transaction():
        conn.execute(FINISH_INDEX_SQL, {"params": Jsonb(params), "set_id": set_id})
    conn.commit()
    log.info(json.dumps({"event": "hnsw_built", **params}))
    return params


def _set_info(conn: Connection, set_id: int) -> dict[str, Any]:
    cur = conn.execute(SET_INFO_SQL, {"set_id": set_id})
    names = [d.name for d in cur.description]
    out = dict(zip(names, cur.fetchone(), strict=True))
    conn.commit()
    return out
