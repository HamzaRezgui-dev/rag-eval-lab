"""Export one stored retrieval run as a small test fixture (tests/data/recorded_run_*.json.gz).

Per question: external id, type, gold chunk ids and the stored gold ranks. With binary
relevance these fully determine every metric, so the cli test can replay the run through
the own module and ranx and compare with the metrics stored in eval_run. Chunk ids are
opaque numbers here; no corpus text is exported.

    python -I scripts/export_recorded_run.py <run_id> <out.json.gz>

Connection from the libpq environment (PGHOST, PGUSER, PGPASSWORD, PGDATABASE).
"""

from __future__ import annotations

import gzip
import json
import sys
from pathlib import Path

import psycopg

RUN_SQL = """
SELECT id, config_name, search_mode, config, config_hash, subset, n_questions, corpus_hash,
       corpus_size, code_version, run_key, metrics, model_revisions, embeddings_hashes
FROM eval_run WHERE id = %(id)s AND status = 'complete'
"""
RESULTS_SQL = """
SELECT q.external_id, q.qtype, r.gold_chunk_ids, r.gold_ranks
FROM eval_result r JOIN question q ON q.id = r.question_id
WHERE r.run_id = %(id)s
ORDER BY q.external_id
"""


def main(run_id: str, out: Path) -> None:
    with psycopg.connect("", application_name="export-recorded-run") as conn:
        run = conn.execute(RUN_SQL, {"id": run_id}).fetchone()
        if run is None:
            raise SystemExit(f"no complete run {run_id}")
        cols = [
            "id", "config_name", "search_mode", "config", "config_hash", "subset",
            "n_questions", "corpus_hash", "corpus_size", "code_version", "run_key", "metrics",
            "model_revisions", "embeddings_hashes",
        ]  # fmt: skip
        meta = dict(zip(cols, run, strict=True))
        rows = conn.execute(RESULTS_SQL, {"id": run_id}).fetchall()
    metrics = meta.pop("metrics")
    doc = {
        **{k: (str(v) if k == "id" else v) for k, v in meta.items()},
        "ks": meta["config"]["ks"],
        "depth": meta["config"]["depth"],
        "metrics": {g: metrics[g] for g in ("overall", "bridge", "comparison")},
        "questions": [
            {"qid": qid, "qtype": qtype, "gold": list(gold), "gold_ranks": list(ranks)}
            for qid, qtype, gold, ranks in rows
        ],
    }
    blob = json.dumps(doc, sort_keys=True, separators=(",", ":")).encode()
    out.write_bytes(gzip.compress(blob, mtime=0))
    print(f"{out}: {len(rows)} questions, {out.stat().st_size} bytes")


if __name__ == "__main__":
    main(sys.argv[1], Path(sys.argv[2]))
