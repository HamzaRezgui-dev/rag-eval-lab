"""Postgres full-text retrieval ("Postgres FTS", lexical, BM25-like but not BM25; ADR-008).

The query is an OR of the question's lexemes, built inside SQL by `or_tsquery`
(migration 20261205120000). The question is passed as a bind parameter only.
Ties are broken by chunk id ascending, as in the eval (plan.md section 9).
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from psycopg import Connection

# Only bind parameters. No user text is ever formatted into this string. Always scoped to
# one corpus: the caller says which (ml-serve: retrieval/corpus.py; eval: the run's
# corpus). There is no implicit "active corpus" any more (M3; it was max(corpus.id)).
FTS_SQL = """
WITH q AS (SELECT or_tsquery(%(query)s::text, %(max_lexemes)s::int) AS tsq)
SELECT c.id, c.title, c.text, c.sentences, ts_rank_cd(c.tsv, q.tsq) AS score
FROM chunk c, q
WHERE c.corpus_id = %(corpus_id)s::int AND c.tsv @@ q.tsq
ORDER BY score DESC, c.id ASC
LIMIT %(k)s::int
"""

# Same ranking, but with AND semantics (plainto_tsquery). Kept only for the
# AND-vs-OR comparison recorded in docs/lessons.md; not used on the request path.
FTS_AND_SQL = """
WITH q AS (SELECT plainto_tsquery('english', %(query)s::text) AS tsq)
SELECT c.id, c.title, c.text, c.sentences, ts_rank_cd(c.tsv, q.tsq) AS score
FROM chunk c, q
WHERE c.corpus_id = %(corpus_id)s::int AND c.tsv @@ q.tsq
ORDER BY score DESC, c.id ASC
LIMIT %(k)s::int
"""

GOLD_SQL = """
SELECT g.chunk_id, g.supporting_sent_ids
FROM question q JOIN question_gold g ON g.question_id = q.id
WHERE q.external_id = %(qid)s::text
  AND q.corpus_id = %(corpus_id)s::int
"""

# Title, text and sentences of chunks found by id (dense and hybrid results carry ids
# only). Scoped to the corpus too, so an id from another corpus can never be shown.
CHUNKS_BY_ID_SQL = """
SELECT c.id, c.title, c.text, c.sentences
FROM chunk c
WHERE c.id = ANY(%(ids)s::bigint[]) AND c.corpus_id = %(corpus_id)s::int
"""


@dataclass(frozen=True)
class Hit:
    chunk_id: int
    rank: int
    score: float
    title: str
    text: str
    sentences: list[str]

    def as_dict(self) -> dict[str, Any]:
        return {
            "chunkId": self.chunk_id,
            "rank": self.rank,
            "score": self.score,
            "title": self.title,
            "text": self.text,
            "sentences": self.sentences,
        }


def fts_search(
    conn: Connection,
    query: str,
    k: int,
    max_lexemes: int = 32,
    mode: str = "or",
    *,
    corpus_id: int,
) -> list[Hit]:
    """Top-k of one corpus by ts_rank_cd, ties by chunk id."""
    if not query:
        return []
    if mode not in ("or", "and"):
        raise ValueError("mode must be 'or' or 'and'")
    params = {"query": query, "k": k, "max_lexemes": max_lexemes, "corpus_id": corpus_id}
    with conn.cursor() as cur:
        cur.execute(FTS_SQL if mode == "or" else FTS_AND_SQL, params)
        rows = cur.fetchall()
    return [
        Hit(
            chunk_id=int(r[0]),
            rank=i + 1,
            score=float(r[4]),
            title=r[1],
            text=r[2],
            sentences=list(r[3]),
        )
        for i, r in enumerate(rows)
    ]


def gold_for_question(
    conn: Connection, question_external_id: str, corpus_id: int
) -> dict[int, list[int]]:
    with conn.cursor() as cur:
        cur.execute(GOLD_SQL, {"qid": question_external_id, "corpus_id": corpus_id})
        return {int(r[0]): list(r[1]) for r in cur.fetchall()}


def hits_for_ids(conn: Connection, ranked: list[tuple[int, float]], corpus_id: int) -> list[Hit]:
    """Hits in the given (chunk id, score) order, with title, text and sentences."""
    if not ranked:
        return []
    with conn.cursor() as cur:
        cur.execute(CHUNKS_BY_ID_SQL, {"ids": [c for c, _ in ranked], "corpus_id": corpus_id})
        rows = {int(r[0]): r for r in cur.fetchall()}
    out = []
    for chunk_id, score in ranked:
        r = rows.get(chunk_id)
        if r is None:  # not in this corpus: never shown
            continue
        out.append(
            Hit(
                chunk_id=chunk_id,
                rank=len(out) + 1,
                score=float(score),
                title=r[1],
                text=r[2],
                sentences=list(r[3]),
            )
        )
    return out
