"""Which corpus ml-serve answers from (M3; replaces "the newest corpus", max(corpus.id)).

The served corpus is chosen explicitly: a `ready` corpus of the HotpotQA adapter whose
subset is the configured one (`SERVE_SUBSET`). If no subset is configured, the database
must hold exactly one ready corpus; two or more is an error, never a guess. A corpus in
status `loading` (an ingest in progress or crashed) is never served.

Dense and hybrid search also need the corpus's vectors for the live embedder, the
embedder's HNSW index (when the live config searches in hnsw mode), and that index must
hold this corpus only: the partial index is per embedder (ADR-006) and
the corpus filter is applied after the index scan, so a second corpus with the same
embedder would silently shrink the result list (the eval refuses the same case; plan.md
section 7). Every check fails with CorpusUnavailableError. Its `permanent` flag
separates what waiting cannot fix (two or more ready corpora and no SERVE_SUBSET, no
vector set, no index, an index shared by two corpora: an operator has to act) from what
clears by itself (no ready corpus yet, vectors still being embedded or indexed). The
HTTP layer answers the first with 422 `config_unavailable` (not retryable) and the
second with 503 `not_ready` + Retry-After; /health reports the state per live config.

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
# The index is looked up by name through the role's search_path (schema `rag` in dev/CI,
# the active release schema in production), never by a hard-coded schema.
DENSE_STATE_SQL = """
SELECT (SELECT es.status FROM embedding_set es
        WHERE es.corpus_id = %(corpus_id)s::int AND es.embedder_id = %(embedder_id)s::text),
       (SELECT count(*) FROM embedding_set es
        WHERE es.embedder_id = %(embedder_id)s::text),
       to_regclass(embedding_index_name(%(embedder_id)s::text)) IS NOT NULL
"""

# Reasons nothing but an operator can clear: embed, index, separate the corpora, or set
# SERVE_SUBSET when two or more ready corpora exist (ambiguous is a misconfiguration,
# not a state that clears by waiting). `none` stays transient: an ingest may be running.
PERMANENT_REASONS = frozenset({"ambiguous", "no_vectors", "no_index", "shared_index"})


class CorpusUnavailableError(Exception):
    """No corpus can be served. `reason`: none (no ready corpus yet: transient);
    embedding (vectors or index being built: transient); ambiguous, no_vectors,
    no_index, shared_index (permanent until an operator acts). The message is for logs only (no
    request input)."""

    def __init__(self, reason: str, message: str):
        super().__init__(message)
        self.reason = reason

    @property
    def permanent(self) -> bool:
        return self.reason in PERMANENT_REASONS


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


def check_dense_ready(
    conn: Connection, corpus: ServedCorpus, embedder_id: str, needs_index: bool = True
) -> None:
    status, n_sets, has_index = conn.execute(
        DENSE_STATE_SQL, {"corpus_id": corpus.id, "embedder_id": embedder_id}
    ).fetchone()
    if status is None:
        raise CorpusUnavailableError(
            "no_vectors", f"corpus {corpus.subset!r} has no {embedder_id} vectors (run embed)"
        )
    if status != "ready":
        raise CorpusUnavailableError(
            "embedding", f"{embedder_id} vectors of {corpus.subset!r} are {status} (in progress)"
        )
    if n_sets != 1:
        raise CorpusUnavailableError(
            "shared_index",
            f"{n_sets} corpora have {embedder_id} vectors; the HNSW index must hold one",
        )
    if needs_index and not has_index:
        raise CorpusUnavailableError(
            "no_index", f"no HNSW index for {embedder_id} (run `ml index`)"
        )
