"""One-off AND vs OR comparison for Postgres FTS (plan.md M1, recorded in lessons.md).

Not the M2 metrics module: a small, self-contained check over the ingested questions.
Reports, per mode: questions with zero results, mean matched rows, hit@k, both_hit@k,
recall@k and MRR@k, overall and by question type, plus query time.
"""

from __future__ import annotations

import statistics
import time
from typing import Any

from psycopg import Connection

from rag_eval_ml.retrieval.fts import fts_search

QUESTIONS_SQL = """
SELECT q.text, q.qtype, array_agg(g.chunk_id ORDER BY g.chunk_id)
FROM question q JOIN question_gold g ON g.question_id = q.id
WHERE q.corpus_id = %(corpus_id)s::int
GROUP BY q.id, q.text, q.qtype
ORDER BY q.id
"""

MATCHED_OR = """
SELECT count(*) FROM chunk
WHERE corpus_id = %(corpus_id)s::int AND tsv @@ or_tsquery(%(q)s::text, 32)
"""
MATCHED_AND = """
SELECT count(*) FROM chunk
WHERE corpus_id = %(corpus_id)s::int AND tsv @@ plainto_tsquery('english', %(q)s::text)
"""


def _agg(rows: list[dict[str, float]]) -> dict[str, float]:
    if not rows:
        return {}
    keys = rows[0].keys()
    return {key: round(sum(r[key] for r in rows) / len(rows), 4) for key in keys}


def compare_and_or(conn: Connection, corpus_id: int, k: int = 10) -> dict[str, Any]:
    """Over the questions of one corpus (the served one, chosen by the caller)."""
    with conn.cursor() as cur:
        cur.execute(QUESTIONS_SQL, {"corpus_id": corpus_id})
        questions = cur.fetchall()
    out: dict[str, Any] = {"k": k, "n_questions": len(questions), "corpus_id": corpus_id}
    for mode in ("or", "and"):
        per_q: dict[str, list[dict[str, float]]] = {"overall": []}
        zero = 0
        matched: list[int] = []
        times: list[float] = []
        for text, qtype, gold_ids in questions:
            gold = set(gold_ids)
            t0 = time.perf_counter()
            hits = fts_search(conn, text, k, mode=mode, corpus_id=corpus_id)
            times.append((time.perf_counter() - t0) * 1000)
            with conn.cursor() as cur:
                cur.execute(
                    MATCHED_OR if mode == "or" else MATCHED_AND,
                    {"q": text, "corpus_id": corpus_id},
                )
                matched.append(int(cur.fetchone()[0]))
            ranked = [h.chunk_id for h in hits]
            if not ranked:
                zero += 1
            found = [r for r in ranked if r in gold]
            first = next((i + 1 for i, r in enumerate(ranked) if r in gold), None)
            m = {
                "hit": 1.0 if found else 0.0,
                "both_hit": 1.0 if gold and gold <= set(ranked) else 0.0,
                "recall": len(found) / len(gold) if gold else 0.0,
                "mrr": 1.0 / first if first else 0.0,
            }
            per_q["overall"].append(m)
            per_q.setdefault(qtype, []).append(m)
        out[mode] = {
            "zero_result_questions": zero,
            "mean_matched_rows": round(statistics.mean(matched), 1),
            "median_query_ms": round(statistics.median(times), 2),
            "metrics_at_k": {name: _agg(rows) for name, rows in per_q.items()},
        }
    return out
