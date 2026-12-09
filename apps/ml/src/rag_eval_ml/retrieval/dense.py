"""Dense retrieval in pgvector: exact scan or the partial HNSW index of one embedder.

Score = cosine similarity (1 - cosine distance). Final order: distance ascending, then
chunk id ascending (plan.md section 9 tie rule).

- exact: distances are computed in a MATERIALIZED CTE and sorted outside it, so no
  index can supply the order: every vector of the embedder in the corpus is scanned.
  Deterministic; used by CI and as the reference of the ANN check. (A plain
  `ORDER BY embedding <=> q, chunk_id` is NOT exact: the planner serves the first key
  from the HNSW index and adds an Incremental Sort, so results were capped at
  ef_search rows and approximate; lessons.md. A plan test guards this.)
- hnsw: the inner query orders by distance only, which the partial index
  (`WHERE embedder_id = '<id>'`, ADR-006) serves; the outer query re-applies the tie
  rule. pgvector returns at most `hnsw.ef_search` rows from an index scan, so callers
  need ef_search >= k. The embedder id is a bind parameter: statements are never
  prepared (prepare=False), so each plan sees the value and can match the partial
  index predicate (a generic plan with $1 could not). One corpus per embedder is
  assumed for HNSW (plan.md section 7); the eval checks it before running.

`hnsw.ef_search` is set with set_config(..., is_local => true) inside the transaction,
never by string formatting (threat model SQL-2), together with enable_seqscan and
enable_sort off, so the planner cannot swap the index for an exact scan.
"""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np
from psycopg import Connection

from rag_eval_ml.embedders.base import as_array

EXACT_SQL = """
WITH scored AS MATERIALIZED (
  SELECT ce.chunk_id, ce.embedding <=> %(q)s::vector AS distance
  FROM chunk_embedding ce
  JOIN chunk c ON c.id = ce.chunk_id
  WHERE ce.embedder_id = %(embedder)s::text AND c.corpus_id = %(corpus_id)s::int
)
SELECT chunk_id, 1 - distance AS score
FROM scored
ORDER BY distance, chunk_id
LIMIT %(k)s::int
"""

HNSW_SQL = """
WITH ann AS MATERIALIZED (
  SELECT ce.chunk_id, ce.embedding <=> %(q)s::vector AS distance
  FROM chunk_embedding ce
  WHERE ce.embedder_id = %(embedder)s::text
  ORDER BY ce.embedding <=> %(q)s::vector
  LIMIT %(k)s::int
)
SELECT a.chunk_id, 1 - a.distance AS score
FROM ann a
JOIN chunk c ON c.id = a.chunk_id
WHERE c.corpus_id = %(corpus_id)s::int
ORDER BY a.distance, a.chunk_id
"""

# hnsw mode, inside the transaction: ef_search, and no seq scan or explicit sort, so the
# planner has to take the HNSW index. Without the last two, an ANALYZE on a small table
# (the 992-row ci corpus) made the planner prefer a seq scan + top-N sort: the "hnsw" run
# was silently exact (lessons.md, M2 re-review).
SET_EF_SQL = """
SELECT set_config('hnsw.ef_search', %(ef)s::text, true),
       set_config('enable_seqscan', 'off', true),
       set_config('enable_sort', 'off', true)
"""

MODES = ("exact", "hnsw")


@dataclass(frozen=True)
class DenseHit:
    chunk_id: int
    score: float


def dense_search(
    conn: Connection,
    embedder_id: str,
    query_vec: np.ndarray,
    k: int,
    corpus_id: int,
    mode: str = "exact",
    ef_search: int | None = None,
) -> list[DenseHit]:
    if mode not in MODES:
        raise ValueError(f"mode must be one of {MODES}")
    params = {
        "q": as_array(query_vec),
        "embedder": embedder_id,
        "corpus_id": corpus_id,
        "k": k,
    }
    # force_rollback: the settings below end with this block whether it is a transaction
    # (eval, autocommit connection) or a savepoint inside the caller's transaction
    # (ml-serve's per-request snapshot). The query only reads, so nothing is lost.
    with conn.transaction(force_rollback=True), conn.cursor() as cur:
        if mode == "hnsw":
            if ef_search is None or ef_search < k:
                raise ValueError("hnsw mode needs ef_search >= k (pgvector caps results at it)")
            cur.execute(SET_EF_SQL, {"ef": ef_search})
        cur.execute(EXACT_SQL if mode == "exact" else HNSW_SQL, params, prepare=False)
        rows = cur.fetchall()
    return [DenseHit(chunk_id=int(r[0]), score=float(r[1])) for r in rows]
