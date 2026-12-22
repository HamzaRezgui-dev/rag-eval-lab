"""Checks on loaded corpus data, run by export (on `rag`) and import (on `rag_rN`).

Every query is unqualified: the caller sets search_path to the schema being checked
(set_config(..., is_local => true) inside its transaction), exactly how ml-serve reads a
release. Hashes are recomputed from the rows in the database, never copied from them:
- corpus_hash: the ingest formula (ingest.corpus_hash_from_parts) over documents,
  questions and gold labels;
- embeddings hashes: embed.vectors_hash over the vectors read back (what is served is
  what is hashed), streamed with a server-side cursor (the ops container has 384 MB);
- ANN parity: a stored dense run replayed through the new HNSW index from the stored
  question vectors (SQL only, no model), top-k overlap with the stored ranking;
- FTS: a stored fts run replayed (same SQL as the live path), plus a title smoke query
  through the GIN index.
"""

from __future__ import annotations

import statistics
from typing import Any

from psycopg import Connection

from rag_eval_ml.embed import eval_query_text, vectors_hash
from rag_eval_ml.embedders.base import as_array
from rag_eval_ml.ingest import corpus_hash_from_parts
from rag_eval_ml.retrieval.dense import dense_search
from rag_eval_ml.retrieval.fts import fts_search

CORPUS_ROW_SQL = """
SELECT id, subset, corpus_hash, status, adapter, dataset_revision
FROM corpus WHERE id = %(corpus_id)s::int
"""
HASH_DOCS_SQL = """
SELECT external_ref, content_hash FROM document WHERE corpus_id = %(corpus_id)s::int
"""
HASH_QUESTIONS_SQL = """
SELECT q.external_id, q.text, q.answer, q.qtype, q.level,
       coalesce(array_agg(d.external_ref ORDER BY g.chunk_id)
                  FILTER (WHERE g.chunk_id IS NOT NULL), ARRAY[]::text[]),
       coalesce(json_agg(g.supporting_sent_ids ORDER BY g.chunk_id)
                  FILTER (WHERE g.chunk_id IS NOT NULL), '[]'::json)
FROM question q
LEFT JOIN question_gold g ON g.question_id = q.id
LEFT JOIN chunk c ON c.id = g.chunk_id
LEFT JOIN document d ON d.id = c.document_id
WHERE q.corpus_id = %(corpus_id)s::int
GROUP BY q.id
"""
CHUNK_VECTORS_SQL = """
SELECT c.uid, ce.embedding FROM chunk_embedding ce JOIN chunk c ON c.id = ce.chunk_id
WHERE c.corpus_id = %(corpus_id)s::int AND ce.embedder_id = %(embedder_id)s::text
ORDER BY c.uid
"""
QUESTION_VECTORS_SQL = """
SELECT q.external_id, qe.embedding FROM question_embedding qe JOIN question q
  ON q.id = qe.question_id
WHERE q.corpus_id = %(corpus_id)s::int AND qe.embedder_id = %(embedder_id)s::text
ORDER BY q.external_id
"""
PARITY_RUN_SQL = """
SELECT r.kind, r.status, r.corpus_id, r.search_mode, r.config ->> 'retriever',
       r.embeddings_hashes -> %(embedder_id)s::text ->> 'embeddings_hash'
FROM eval_run r WHERE r.id = %(run_id)s::uuid
"""
PARITY_ROWS_SQL = """
SELECT er.question_id, er.ranked_chunk_ids, qe.embedding
FROM eval_result er
JOIN question_embedding qe
  ON qe.question_id = er.question_id AND qe.embedder_id = %(embedder_id)s::text
WHERE er.run_id = %(run_id)s::uuid
ORDER BY er.question_id
"""
FTS_RUN_SQL = """
SELECT r.id, coalesce((r.config ->> 'max_lexemes')::int, 32)
FROM eval_run r
WHERE r.corpus_id = %(corpus_id)s::int AND r.status = 'complete' AND r.kind = 'retrieval'
  AND r.config ->> 'retriever' = 'fts'
ORDER BY r.created_at DESC, r.id
LIMIT 1
"""
FTS_ROWS_SQL = """
SELECT er.question_id, q.text, er.ranked_chunk_ids
FROM eval_result er JOIN question q ON q.id = er.question_id
WHERE er.run_id = %(run_id)s::uuid
ORDER BY er.question_id
LIMIT %(n)s::int
"""
# The chunk must match a query built from its own title, through the GIN index (seq
# scan off), so the generated tsv column and the index exist and agree.
TITLE_SMOKE_SQL = """
SELECT c.id, c.title,
       or_tsquery(c.title, 32) IS NOT NULL,
       EXISTS (SELECT 1 FROM chunk x
               WHERE x.id = c.id AND x.tsv @@ or_tsquery(c.title, 32))
FROM chunk c
WHERE c.corpus_id = %(corpus_id)s::int
ORDER BY c.id
LIMIT %(n)s::int
"""
NO_SEQSCAN_SQL = "SELECT set_config('enable_seqscan', 'off', true)"
INDEXES_SQL = """
SELECT am.amname, count(*)
FROM pg_index x
JOIN pg_class i ON i.oid = x.indexrelid
JOIN pg_class t ON t.oid = x.indrelid
JOIN pg_am am ON am.oid = i.relam
WHERE t.relnamespace = to_regnamespace(%(schema)s::text)
GROUP BY am.amname
"""

PARITY_MIN_OVERLAP = 0.98  # system-design 6.5; measured value reported next to it
FTS_MIN_OVERLAP = 0.99
FTS_REPLAY_QUESTIONS = 50
SMOKE_CHUNKS = 50


class VerificationError(Exception):
    """Loaded data differs from what the bundle (or the database) says it is."""


def corpus_hash_from_db(conn: Connection, corpus_id: int) -> str:
    row = conn.execute(CORPUS_ROW_SQL, {"corpus_id": corpus_id}).fetchone()
    if row is None:
        raise VerificationError(f"corpus {corpus_id} is missing")
    _, subset, _, _, adapter, revision = row
    docs = conn.execute(HASH_DOCS_SQL, {"corpus_id": corpus_id}).fetchall()
    questions = [
        (ext, text, answer, qtype, level, list(zip(refs, sent_ids, strict=True)))
        for ext, text, answer, qtype, level, refs, sent_ids in conn.execute(
            HASH_QUESTIONS_SQL, {"corpus_id": corpus_id}
        )
    ]
    return corpus_hash_from_parts(adapter, revision, subset, docs, questions)


def _streamed_hash(conn: Connection, questions: bool, params: dict[str, Any]) -> tuple[int, str]:
    n = 0

    def rows():
        nonlocal n
        with conn.cursor(name="bundle_vectors") as cur:
            cur.itersize = 2000
            cur.execute(QUESTION_VECTORS_SQL if questions else CHUNK_VECTORS_SQL, params)
            for row in cur:
                n += 1
                yield row

    h = vectors_hash(rows())  # iterates once, in order; never holds every vector
    return n, h


def vector_hashes_from_db(conn: Connection, corpus_id: int, embedder_id: str) -> dict[str, Any]:
    key = {"corpus_id": corpus_id, "embedder_id": embedder_id}
    n, h = _streamed_hash(conn, False, key)
    nq, qh = _streamed_hash(conn, True, key)
    return {
        "n_vectors": n,
        "embeddings_hash": h,
        "n_question_vectors": nq,
        "question_embeddings_hash": qh,
    }


def check_parity_run(
    conn: Connection, run_id: str, corpus_id: int, embedder_id: str, embeddings_hash: str
) -> str:
    """The run must be a complete dense retrieval run of this corpus and these vectors.
    Returns its search mode."""
    row = conn.execute(PARITY_RUN_SQL, {"run_id": run_id, "embedder_id": embedder_id}).fetchone()
    if row is None:
        raise VerificationError(f"parity run {run_id} is not in the data")
    kind, status, run_corpus, mode, retriever, run_hash = row
    if (kind, status, retriever) != ("retrieval", "complete", "dense") or run_corpus != corpus_id:
        raise VerificationError(f"run {run_id} is not a complete dense run of corpus {corpus_id}")
    if run_hash != embeddings_hash:
        raise VerificationError(f"run {run_id} was made with other {embedder_id} vectors")
    return mode


def ann_parity(
    conn: Connection,
    run_id: str,
    corpus_id: int,
    embedder_id: str,
    ef_search: int,
    k: int = 10,
) -> dict[str, Any]:
    """Replay the stored run's questions through the HNSW index of this schema."""
    overlaps: list[float] = []
    for _qid, ranked, vec in conn.execute(
        PARITY_ROWS_SQL, {"run_id": run_id, "embedder_id": embedder_id}
    ):
        stored = list(ranked[:k])
        if not stored:
            continue
        got = dense_search(
            conn,
            embedder_id,
            as_array(vec),
            k,
            corpus_id,
            mode="hnsw",
            ef_search=max(ef_search, k),
        )
        kk = len(stored)
        overlaps.append(len({h.chunk_id for h in got[:kk]} & set(stored)) / kk)
    if not overlaps:
        raise VerificationError(f"parity run {run_id} has no results with question vectors")
    return {
        "run_id": run_id,
        "k": k,
        "ef_search": ef_search,
        "n_questions": len(overlaps),
        "mean_overlap": round(statistics.fmean(overlaps), 5),
        "min_overlap": round(min(overlaps), 5),
        "questions_below_1": sum(1 for x in overlaps if x < 1.0),
        "threshold": PARITY_MIN_OVERLAP,
    }


def fts_check(conn: Connection, corpus_id: int, k: int = 10) -> dict[str, Any]:
    out: dict[str, Any] = {}
    run = conn.execute(FTS_RUN_SQL, {"corpus_id": corpus_id}).fetchone()
    if run is not None:
        run_id, max_lexemes = run
        overlaps, exact = [], 0
        for _qid, text, ranked in conn.execute(
            FTS_ROWS_SQL, {"run_id": run_id, "n": FTS_REPLAY_QUESTIONS}
        ):
            stored = list(ranked[:k])
            hits = fts_search(conn, eval_query_text(text), k, max_lexemes, corpus_id=corpus_id)
            got = [h.chunk_id for h in hits]
            exact += int(got == stored)
            overlaps.append(len(set(got) & set(stored)) / len(stored) if stored else float(not got))
        out["replay"] = {
            "run_id": str(run_id),
            "n_questions": len(overlaps),
            "identical_top_k": exact,
            "mean_overlap": round(statistics.fmean(overlaps), 5) if overlaps else None,
            "threshold": FTS_MIN_OVERLAP,
        }
    with conn.transaction(force_rollback=True):
        conn.execute(NO_SEQSCAN_SQL)
        rows = conn.execute(TITLE_SMOKE_SQL, {"corpus_id": corpus_id, "n": SMOKE_CHUNKS}).fetchall()
    with_lexemes = [r for r in rows if r[2]]
    out["title_smoke"] = {
        "chunks": len(rows),
        "with_lexemes": len(with_lexemes),
        "matched": sum(1 for r in with_lexemes if r[3]),
    }
    return out


def index_counts(conn: Connection, schema: str) -> dict[str, int]:
    return {am: int(n) for am, n in conn.execute(INDEXES_SQL, {"schema": schema})}
