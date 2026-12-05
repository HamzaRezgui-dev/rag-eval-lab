"""Load a corpus subset into Postgres (runs as the `ops` role, never as ml-serve).

Idempotent: one transaction deletes the existing (corpus name, subset) and reloads it,
so a crash leaves the previous state and a re-run gives the same rows.
"""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from psycopg import Connection
from psycopg.types.json import Jsonb

from rag_eval_ml.adapters.hotpotqa import ADAPTER_VERSION, HotpotQAAdapter, load_jsonl
from rag_eval_ml.subsets import SUBSET_SEED, SUBSET_SIZES, QuestionRef, select_subset

CI_FIXTURE_DIR = "ci"


class FixtureIntegrityError(Exception):
    pass


@dataclass(frozen=True)
class Source:
    records: list[dict[str, Any]]
    dataset_revision: str


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for block in iter(lambda: fh.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def load_ci_fixture(fixtures_dir: Path) -> Source:
    """Read the committed fixture after checking its sha256 against the manifest."""
    folder = fixtures_dir / CI_FIXTURE_DIR
    manifest = json.loads((folder / "manifest.json").read_text(encoding="utf-8"))
    path = folder / manifest["fixture"]["file"]
    actual = sha256_file(path)
    if actual != manifest["fixture"]["sha256"]:
        raise FixtureIntegrityError(f"fixture sha256 mismatch for {path.name}")
    return Source(records=load_jsonl(path), dataset_revision=manifest["dataset"]["revision"])


def select_records(records: list[dict[str, Any]], subset: str) -> list[dict[str, Any]]:
    ids = select_subset(
        (QuestionRef(id=r["id"], type=r["type"]) for r in records), SUBSET_SIZES[subset]
    )
    by_id = {r["id"]: r for r in records}
    return [by_id[i] for i in ids]


def ingest(conn: Connection, source: Source, subset: str) -> dict[str, Any]:
    records = select_records(source.records, subset)
    adapter = HotpotQAAdapter(records)
    lic = adapter.license
    with conn.transaction(), conn.cursor() as cur:
        cur.execute("DELETE FROM corpus WHERE name = %s AND subset = %s", (adapter.name, subset))
        cur.execute(
            """
            INSERT INTO corpus (name, adapter, source_url, license_spdx, attribution,
                                dataset_revision, subset)
            VALUES (%s, %s, %s, %s, %s, %s, %s) RETURNING id
            """,
            (
                adapter.name,
                f"{type(adapter).__name__}/{ADAPTER_VERSION}",
                lic.source_url,
                lic.spdx,
                lic.attribution,
                source.dataset_revision,
                subset,
            ),
        )
        corpus_id = cur.fetchone()[0]

        docs = list(adapter.documents())
        with cur.copy(
            "COPY document (corpus_id, external_ref, title, url, content_hash, metadata) FROM STDIN"
        ) as copy:
            for d in docs:
                copy.write_row(
                    (corpus_id, d.external_ref, d.title, d.url, d.content_hash, Jsonb(d.metadata))
                )
        cur.execute("SELECT external_ref, id FROM document WHERE corpus_id = %s", (corpus_id,))
        doc_ids = dict(cur.fetchall())

        n_chunks = 0
        with cur.copy(
            "COPY chunk (corpus_id, document_id, ordinal, title, text, sentences) FROM STDIN"
        ) as copy:
            for d in docs:
                for c in adapter.chunk(d):
                    copy.write_row(
                        (
                            corpus_id,
                            doc_ids[c.document_ref],
                            c.ordinal,
                            c.title,
                            c.text,
                            Jsonb(list(c.sentences)),
                        )
                    )
                    n_chunks += 1
        # One chunk per document for HotpotQA (ADR-007): gold maps document -> chunk 0.
        cur.execute(
            "SELECT d.external_ref, c.id FROM chunk c JOIN document d ON d.id = c.document_id "
            "WHERE c.corpus_id = %s AND c.ordinal = 0",
            (corpus_id,),
        )
        chunk_by_doc = dict(cur.fetchall())

        questions = list(adapter.questions())
        with cur.copy(
            "COPY question (corpus_id, external_id, text, answer, qtype, level, subsets) FROM STDIN"
        ) as copy:
            for q in questions:
                copy.write_row(
                    (corpus_id, q.external_id, q.text, q.answer, q.qtype, q.level, [subset])
                )
        cur.execute("SELECT external_id, id FROM question WHERE corpus_id = %s", (corpus_id,))
        qids = dict(cur.fetchall())

        n_gold = 0
        with cur.copy(
            "COPY question_gold (question_id, chunk_id, supporting_sent_ids) FROM STDIN"
        ) as copy:
            for q in questions:
                for g in q.gold:
                    copy.write_row(
                        (qids[q.external_id], chunk_by_doc[g.document_ref], list(g.sent_ids))
                    )
                    n_gold += 1

        cur.execute(
            "UPDATE corpus SET n_documents = %s, n_chunks = %s WHERE id = %s",
            (len(docs), n_chunks, corpus_id),
        )
    cur_report = adapter.report.as_dict()
    cur_report.update(
        {
            "corpus_id": corpus_id,
            "subset": subset,
            "seed": SUBSET_SEED,
            "n_chunks": n_chunks,
            "n_gold_links": n_gold,
            "dataset_revision": source.dataset_revision,
        }
    )
    return cur_report
