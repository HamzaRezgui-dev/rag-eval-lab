"""Which corpus ml-serve answers from (M3; replaces "the newest corpus", max(corpus.id)).

The served corpus is chosen explicitly: a `ready` corpus of the HotpotQA adapter whose
subset is the configured one (`SERVE_SUBSET`). If no subset is configured, the database
must hold exactly one ready corpus; two or more is an error, never a guess. A corpus in
status `loading` (an ingest in progress or crashed) is never served.

Dense and hybrid search also need the corpus's vectors for the live embedder, and the
HNSW index must hold that corpus only: the partial index is per embedder (ADR-006) and
the corpus filter is applied after the index scan, so a second corpus with the same
embedder would silently shrink the result list (the eval refuses the same case; plan.md
section 7). Both checks fail with CorpusUnavailableError, which the HTTP layer turns into
503 `not_ready`.

Resolution runs on every request, on the request's own connection: a re-ingest (new
corpus id) is picked up at once, and a request never mixes two corpora.
"""

from __future__ import annotations

from dataclasses import dataclass

from psycopg import Connection

from rag_eval_ml.adapters.hotpotqa import ADAPTER_NAME

SERVED_CORPUS_SQL = """
SELECT c.id, c.subset, c.corpus_hash
FROM corpus c
WHERE c.name = %(name)s::text AND c.status = 'ready'
  AND (%(subset)s::text IS NULL OR c.subset = %(subset)s::text)
ORDER BY c.id
"""
DENSE_STATE_SQL = """
SELECT (SELECT es.status FROM embedding_set es
        WHERE es.corpus_id = %(corpus_id)s::int AND es.embedder_id = %(embedder_id)s::text),
       (SELECT count(*) FROM embedding_set es
        WHERE es.embedder_id = %(embedder_id)s::text)
"""


class CorpusUnavailableError(Exception):
    """No corpus can be served. `reason` is one of: none, ambiguous, no_vectors,
    shared_index. The message is for logs and the health body (no request input)."""

    def __init__(self, reason: str, message: str):
        super().__init__(message)
        self.reason = reason


@dataclass(frozen=True)
class ServedCorpus:
    id: int
    subset: str
    corpus_hash: str | None


def resolve_corpus(conn: Connection, subset: str | None) -> ServedCorpus:
    rows = conn.execute(SERVED_CORPUS_SQL, {"name": ADAPTER_NAME, "subset": subset}).fetchall()
    if not rows:
        where = f"subset {subset!r}" if subset else "any subset"
        raise CorpusUnavailableError("none", f"no ready corpus for {where}")
    if len(rows) > 1:
        subsets = sorted(r[1] for r in rows)
        raise CorpusUnavailableError(
            "ambiguous", f"{len(rows)} ready corpora ({subsets}); set SERVE_SUBSET to one of them"
        )
    corpus_id, served_subset, corpus_hash = rows[0]
    return ServedCorpus(id=int(corpus_id), subset=served_subset, corpus_hash=corpus_hash)


def check_dense_ready(conn: Connection, corpus: ServedCorpus, embedder_id: str) -> None:
    status, n_sets = conn.execute(
        DENSE_STATE_SQL, {"corpus_id": corpus.id, "embedder_id": embedder_id}
    ).fetchone()
    if status != "ready":
        raise CorpusUnavailableError(
            "no_vectors",
            f"corpus {corpus.subset!r} has no ready {embedder_id} vectors (status {status})",
        )
    if n_sets != 1:
        raise CorpusUnavailableError(
            "shared_index",
            f"{n_sets} corpora have {embedder_id} vectors; the HNSW index must hold one",
        )
