"""Load a corpus subset into Postgres (runs as the `ops` role, never as ml-serve).

Idempotent (system-design 6.3): the corpus gets a `corpus_hash` over its documents,
questions, gold labels, adapter version, dataset revision and subset. If a ready corpus
with the same hash exists, ingest is a no-op. Otherwise one transaction deletes the
existing (corpus name, subset) and reloads it, so a crash leaves the previous state and
a re-run gives the same rows. Deleting a corpus also deletes its embeddings and eval
runs (cascade); the report says how many runs went.
"""

from __future__ import annotations

import hashlib
import json
import logging
from collections.abc import Iterable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from psycopg import Connection
from psycopg.types.json import Jsonb

from rag_eval_ml.adapters.base import LabeledQuestion, SourceDocument
from rag_eval_ml.adapters.hotpotqa import ADAPTER_VERSION, HotpotQAAdapter, load_jsonl
from rag_eval_ml.embedders.registry import document_text
from rag_eval_ml.subsets import SUBSET_SEED, SUBSET_SIZES, QuestionRef, select_subset
from rag_eval_ml.tokens import TokenCounter, TokenCounts, token_report

log = logging.getLogger("rag_eval_ml.ingest")

CI_FIXTURE_DIR = "ci"

EXISTING_SQL = """
SELECT c.id, c.corpus_hash, c.status,
       EXISTS (SELECT 1 FROM chunk ch WHERE ch.corpus_id = c.id AND ch.n_tokens_gen IS NULL),
       (SELECT count(*) FROM eval_run r WHERE r.corpus_id = c.id),
       c.n_documents, c.n_chunks
FROM corpus c WHERE c.name = %(name)s AND c.subset = %(subset)s
"""
DELETE_SQL = "DELETE FROM corpus WHERE name = %(name)s AND subset = %(subset)s"
INSERT_CORPUS_SQL = """
INSERT INTO corpus (name, adapter, source_url, license_spdx, attribution,
                    dataset_revision, subset, corpus_hash, status)
VALUES (%(name)s, %(adapter)s, %(source_url)s, %(spdx)s, %(attribution)s,
        %(revision)s, %(subset)s, %(corpus_hash)s, 'loading')
RETURNING id
"""
READY_SQL = """
UPDATE corpus SET n_documents = %(n_documents)s, n_chunks = %(n_chunks)s, status = 'ready'
WHERE id = %(corpus_id)s
"""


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


def chunk_uid(title: str, content_hash: str, ordinal: int) -> str:
    """Stable content key. The migration backfills existing rows with the same formula."""
    return hashlib.sha256(f"{title}\x1f{content_hash}\x1f{ordinal}".encode()).hexdigest()


def compute_corpus_hash(
    adapter_id: str,
    dataset_revision: str,
    subset: str,
    docs: list[SourceDocument],
    questions: list[LabeledQuestion],
) -> str:
    return corpus_hash_from_parts(
        adapter_id,
        dataset_revision,
        subset,
        ((d.external_ref, d.content_hash) for d in docs),
        (
            (
                q.external_id,
                q.text,
                q.answer,
                q.qtype,
                q.level,
                [(g.document_ref, list(g.sent_ids)) for g in q.gold],
            )
            for q in questions
        ),
    )


def corpus_hash_from_parts(
    adapter_id: str,
    dataset_revision: str,
    subset: str,
    docs: Iterable[tuple[str, str]],
    questions: Iterable[tuple[str, str, str, str, str, list[tuple[str, list[int]]]]],
) -> str:
    """The corpus_hash formula on plain values: docs as (external_ref, content_hash),
    questions as (external_id, text, answer, qtype, level, [(document_ref, sent_ids)]).
    Used by ingest (from the adapter) and by the bundle import (from database rows)."""
    h = hashlib.sha256()
    h.update(f"adapter={adapter_id}\nrevision={dataset_revision}\nsubset={subset}\n".encode())
    for line in sorted(f"D\x1f{ref}\x1f{content_hash}" for ref, content_hash in docs):
        h.update(line.encode() + b"\n")
    q_lines = sorted(
        json.dumps(
            [ext, text, answer, qtype, level, sorted([ref, list(ids)] for ref, ids in gold)],
            ensure_ascii=False,
        )
        for ext, text, answer, qtype, level, gold in questions
    )
    for line in q_lines:
        h.update(b"Q" + line.encode() + b"\n")
    return h.hexdigest()


def ingest(
    conn: Connection | None,
    source: Source,
    subset: str,
    token_counter: TokenCounter | None = None,
) -> dict[str, Any]:
    records = select_records(source.records, subset)
    adapter = HotpotQAAdapter(records)
    lic = adapter.license
    adapter_id = f"{type(adapter).__name__}/{ADAPTER_VERSION}"
    docs = list(adapter.documents())
    questions = list(adapter.questions())
    corpus_hash = compute_corpus_hash(adapter_id, source.dataset_revision, subset, docs, questions)
    chunks = [c for d in docs for c in adapter.chunk(d)]
    doc_by_ref = {d.external_ref: d for d in docs}
    counts: TokenCounts | None = None
    if token_counter is not None:
        counts = token_counter.count([document_text(c.title, c.text) for c in chunks])

    report: dict[str, Any] = adapter.report.as_dict()
    report.update(
        {
            "subset": subset,
            "seed": SUBSET_SEED,
            "dataset_revision": source.dataset_revision,
            "corpus_hash": corpus_hash,
            "differing_text_titles": adapter.differing_text_titles,
            "tokens": token_report(counts) if counts else None,
            "tokenizer_revisions": token_counter.revisions if token_counter else None,
        }
    )
    if conn is None:  # dry run: the report only
        report.update(
            {
                "dry_run": True,
                "skipped": None,
                "corpus_id": None,
                "n_chunks": len(chunks),
                "n_gold_links": sum(len(q.gold) for q in questions),
                "deleted_runs": 0,
            }
        )
        return report
    key = {"name": adapter.name, "subset": subset}
    with conn.transaction(), conn.cursor() as cur:
        cur.execute(EXISTING_SQL, key)
        existing = cur.fetchone()
        if existing is not None:
            ex_id, ex_hash, ex_status, ex_missing_tokens, ex_runs, _, ex_chunks = existing
            if (
                ex_hash == corpus_hash
                and ex_status == "ready"
                and (counts is None or not ex_missing_tokens)
            ):
                report.update(
                    {
                        "corpus_id": ex_id,
                        "skipped": "same corpus_hash, already ready",
                        "n_chunks": ex_chunks,
                        "n_gold_links": sum(len(q.gold) for q in questions),
                        "deleted_runs": 0,
                    }
                )
                return report
            if ex_runs:
                log.warning(
                    json.dumps(
                        {"event": "ingest_replaces_corpus", "corpus_id": ex_id, "runs": ex_runs}
                    )
                )
            report["deleted_runs"] = int(ex_runs)
        else:
            report["deleted_runs"] = 0
        cur.execute(DELETE_SQL, key)
        cur.execute(
            INSERT_CORPUS_SQL,
            {
                **key,
                "adapter": adapter_id,
                "source_url": lic.source_url,
                "spdx": lic.spdx,
                "attribution": lic.attribution,
                "revision": source.dataset_revision,
                "corpus_hash": corpus_hash,
            },
        )
        corpus_id = cur.fetchone()[0]

        with cur.copy(
            "COPY document (corpus_id, external_ref, title, url, content_hash, metadata) FROM STDIN"
        ) as copy:
            for d in docs:
                copy.write_row(
                    (corpus_id, d.external_ref, d.title, d.url, d.content_hash, Jsonb(d.metadata))
                )
        cur.execute("SELECT external_ref, id FROM document WHERE corpus_id = %s", (corpus_id,))
        doc_ids = dict(cur.fetchall())

        with cur.copy(
            "COPY chunk (corpus_id, document_id, ordinal, title, text, sentences, uid, "
            "n_tokens_embedder, n_tokens_gen) FROM STDIN"
        ) as copy:
            for i, c in enumerate(chunks):
                d = doc_by_ref[c.document_ref]
                copy.write_row(
                    (
                        corpus_id,
                        doc_ids[c.document_ref],
                        c.ordinal,
                        c.title,
                        c.text,
                        Jsonb(list(c.sentences)),
                        chunk_uid(d.title, d.content_hash, c.ordinal),
                        counts.bge[i] if counts else None,
                        counts.gen[i] if counts else None,
                    )
                )
        # One chunk per document for HotpotQA (ADR-007): gold maps document -> chunk 0.
        cur.execute(
            "SELECT d.external_ref, c.id FROM chunk c JOIN document d ON d.id = c.document_id "
            "WHERE c.corpus_id = %s AND c.ordinal = 0",
            (corpus_id,),
        )
        chunk_by_doc = dict(cur.fetchall())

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
            READY_SQL,
            {"n_documents": len(docs), "n_chunks": len(chunks), "corpus_id": corpus_id},
        )
    report.update(
        {"corpus_id": corpus_id, "skipped": None, "n_chunks": len(chunks), "n_gold_links": n_gold}
    )
    return report
