"""`ml bundle export`: corpus, vectors of one embedder and stored runs as a release bundle.

Runs on the dev machine (ml-cli or the ml image) as `ops`, read-only, in one
REPEATABLE READ snapshot of the template schema `rag`, so every file describes the same
state. One corpus ships with vectors (the served subset, `--subset`); `--extra-subset`
adds corpora without vectors whose stored runs the Eval lab shows (the runs refer to
their chunks and questions). Only the chosen embedder's vectors, set and registry row
are exported: granite vectors are never shipped (ADR-022); runs made with them still are.

Before writing anything, the export re-checks what the import will check: corpus hashes
and embeddings hashes recomputed from the rows, and a complete dense run of the served
corpus made with exactly these vectors (the ANN parity reference). A bundle that would
not import is never produced.

Session settings are fixed for the COPY text (ISO dates in UTC, shortest-exact floats),
so the CSV does not depend on the client's defaults.
"""

from __future__ import annotations

import gzip
import hashlib
import logging
import shutil
import time
from collections.abc import Sequence
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from psycopg import Connection

from rag_eval_ml.adapters.hotpotqa import ADAPTER_NAME, HOTPOTQA_LICENSE
from rag_eval_ml.bundle import verify
from rag_eval_ml.bundle.archive import write_bundle
from rag_eval_ml.bundle.manifest import (
    FORMAT,
    FORMAT_VERSION,
    CorpusEntry,
    EmbeddingSetEntry,
    FileEntry,
    LicenseEntry,
    Manifest,
    ParityEntry,
    data_name,
)
from rag_eval_ml.bundle.sqlid import TABLES, TEMPLATE_SCHEMA, export_copy_sql, export_count_sql
from rag_eval_ml.runinfo import cgroup_mem_peak_mb, code_version, db_versions

log = logging.getLogger("rag_eval_ml.bundle")

SNAPSHOT_SQL = "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY"
SESSION_SQL = """
SELECT set_config('search_path', 'rag, public', true),
       set_config('DateStyle', 'ISO, YMD', true),
       set_config('TimeZone', 'UTC', true),
       set_config('IntervalStyle', 'postgres', true),
       set_config('extra_float_digits', '1', true)
"""
MIGRATION_SQL = "SELECT max(version)::text FROM public.schema_migrations"
CORPUS_SQL = """
SELECT id, corpus_hash, status FROM corpus WHERE name = %(name)s::text AND subset = %(subset)s::text
"""
EMBEDDING_SET_SQL = """
SELECT id, status, embeddings_hash, question_embeddings_hash, n_vectors, n_question_vectors,
       index_params
FROM embedding_set WHERE corpus_id = %(corpus_id)s::int AND embedder_id = %(embedder_id)s::text
"""
PARITY_PICK_SQL = """
SELECT id::text, config_name, search_mode, (config ->> 'ef_search')::int
FROM eval_run
WHERE corpus_id = %(corpus_id)s::int AND status = 'complete' AND kind = 'retrieval'
  AND config ->> 'retriever' = 'dense'
  AND embeddings_hashes -> %(embedder_id)s::text ->> 'embeddings_hash' = %(hash)s::text
  AND (%(run_id)s::uuid IS NULL OR id = %(run_id)s::uuid)
ORDER BY (search_mode = 'hnsw') DESC, created_at DESC, id
LIMIT 1
"""
COLUMNS_SQL = """
SELECT a.attname FROM pg_attribute a
WHERE a.attrelid = to_regclass(%(rel)s::text) AND a.attnum > 0 AND NOT a.attisdropped
  AND a.attgenerated = ''
ORDER BY a.attnum
"""

# ef_search of the live dense config (ADR-035), used when the parity reference is an
# exact run (CI stores exact runs only): the import then measures HNSW against exact.
DEFAULT_PARITY_EF = 200
PARITY_K = 10
MODIFIED = "deduplicated: paragraphs deduplicated and merged into a single pool"


class ExportError(Exception):
    pass


def template_columns(conn: Connection, table: str) -> list[str]:
    """Non-generated columns of rag.<table>, in order (the generated tsv is rebuilt by
    the importing database)."""
    cols = [r[0] for r in conn.execute(COLUMNS_SQL, {"rel": f"{TEMPLATE_SCHEMA}.{table}"})]
    if not cols:
        raise ExportError(f"table {TEMPLATE_SCHEMA}.{table} not found")
    return cols


def license_texts(dataset_revision: str, subsets: Sequence[str]) -> tuple[str, str]:
    lic = HOTPOTQA_LICENSE
    license_text = (
        "The data in this bundle is licensed under the Creative Commons Attribution-ShareAlike\n"
        "4.0 International license (CC BY-SA 4.0):\n"
        "https://creativecommons.org/licenses/by-sa/4.0/\n"
        "Legal code: https://creativecommons.org/licenses/by-sa/4.0/legalcode\n\n"
        "The code that produced it (rag-eval-lab) is MIT licensed; that license does not\n"
        "apply to this data.\n"
    )
    notice_text = (
        "rag-eval-lab release bundle: attribution and changes (CC BY-SA 4.0)\n\n"
        f"Attribution: {lic.attribution}\n\n"
        "Source: HotpotQA, Zhilin Yang, Peng Qi, Saizheng Zhang, Yoshua Bengio, William W.\n"
        'Cohen, Ruslan Salakhutdinov, Christopher D. Manning. "HotpotQA: A Dataset for\n'
        'Diverse, Explainable Multi-hop Question Answering". EMNLP 2018.\n'
        "https://hotpotqa.github.io\n"
        f"Copy used: {lic.source_url} (config distractor, split validation) at commit\n"
        f"{dataset_revision}. Paragraph text comes from English Wikipedia (CC BY-SA); each\n"
        "paragraph title is a Wikipedia article title.\n\n"
        f"Modified: {MODIFIED}; subsets {', '.join(subsets)} selected by a fixed rule;\n"
        "stored as database rows. Also included, derived from that text and under the same\n"
        "license: embedding vectors (bge-small-en-v1.5, MIT), token counts, and evaluation\n"
        "runs (rankings, scores, generated answers).\n\n"
        "License: CC BY-SA 4.0, https://creativecommons.org/licenses/by-sa/4.0/\n"
        "If you redistribute this data or a modified version of it, you must do so under\n"
        "CC BY-SA 4.0 (or a compatible license) and keep this notice.\n"
    )
    return license_text, notice_text


def _corpus(conn: Connection, subset: str) -> tuple[int, str]:
    row = conn.execute(CORPUS_SQL, {"name": ADAPTER_NAME, "subset": subset}).fetchone()
    if row is None:
        raise ExportError(f"subset {subset!r} is not ingested")
    corpus_id, corpus_hash, status = row
    if status != "ready" or not corpus_hash:
        raise ExportError(f"corpus {subset!r} is not ready")
    recomputed = verify.corpus_hash_from_db(conn, corpus_id)
    if recomputed != corpus_hash:
        raise ExportError(f"corpus {subset!r}: stored corpus_hash differs from its rows")
    return int(corpus_id), corpus_hash


def _copy_table(
    conn: Connection, table: str, columns: list[str], params: dict[str, Any], tmp: Path
) -> FileEntry:
    path = tmp / data_name(table)
    raw_hash = hashlib.sha256()
    raw_n = 0
    rows = conn.execute(export_count_sql(table), params).fetchone()[0]
    with (
        path.open("wb") as fh,
        gzip.GzipFile(filename="", mode="wb", fileobj=fh, mtime=0, compresslevel=6) as gz,
        conn.cursor() as cur,
        cur.copy(export_copy_sql(table, columns), params) as copy,
    ):
        for data in copy:
            b = bytes(data)
            raw_hash.update(b)
            raw_n += len(b)
            gz.write(b)
    gz_hash = hashlib.sha256()
    with path.open("rb") as fh:
        while block := fh.read(1 << 20):
            gz_hash.update(block)
    return FileEntry(
        table=table,
        name=data_name(table),
        columns=columns,
        rows=int(rows),
        bytes=path.stat().st_size,
        sha256=gz_hash.hexdigest(),
        raw_bytes=raw_n,
        raw_sha256=raw_hash.hexdigest(),
    )


def export_bundle(
    conn: Connection,
    out: Path,
    subset: str,
    embedder_id: str,
    extra_subsets: Sequence[str] = (),
    parity_run: str | None = None,
) -> dict[str, Any]:
    """conn: ops, autocommit=False, pgvector registered. Writes `out` and `out`.sha256."""
    if subset in extra_subsets or len(set(extra_subsets)) != len(extra_subsets):
        raise ExportError("each subset may appear once")
    if out.exists():
        raise ExportError(f"{out} exists; bundles are never overwritten")
    t0 = time.perf_counter()
    tmp = out.with_name(f".{out.name}.tmp")
    if tmp.exists():
        shutil.rmtree(tmp)
    tmp.mkdir(parents=True)
    try:
        conn.rollback()
        conn.execute(SNAPSHOT_SQL)
        conn.execute(SESSION_SQL)
        migration = conn.execute(MIGRATION_SQL).fetchone()[0]
        versions = db_versions(conn)
        served_id, served_hash = _corpus(conn, subset)
        corpora = [CorpusEntry(id=served_id, subset=subset, corpus_hash=served_hash, vectors=True)]
        for extra in extra_subsets:
            cid, chash = _corpus(conn, extra)
            corpora.append(CorpusEntry(id=cid, subset=extra, corpus_hash=chash, vectors=False))
        dataset_revision = conn.execute(
            "SELECT dataset_revision FROM corpus WHERE id = %(id)s::int", {"id": served_id}
        ).fetchone()[0]

        es = conn.execute(
            EMBEDDING_SET_SQL, {"corpus_id": served_id, "embedder_id": embedder_id}
        ).fetchone()
        if es is None or es[1] != "ready":
            raise ExportError(f"no ready {embedder_id} embedding set for {subset!r}")
        set_id, _, emb_hash, q_hash, n_vec, n_qvec, index_params = es
        recomputed = verify.vector_hashes_from_db(conn, served_id, embedder_id)
        if (recomputed["embeddings_hash"], recomputed["question_embeddings_hash"]) != (
            emb_hash,
            q_hash,
        ) or (recomputed["n_vectors"], recomputed["n_question_vectors"]) != (n_vec, n_qvec):
            raise ExportError("stored embeddings hashes differ from the vectors in the database")

        pick = conn.execute(
            PARITY_PICK_SQL,
            {
                "corpus_id": served_id,
                "embedder_id": embedder_id,
                "hash": emb_hash,
                "run_id": parity_run,
            },
        ).fetchone()
        if pick is None:
            raise ExportError(
                f"no complete dense {embedder_id} run of {subset!r} with these vectors "
                "(the import replays one for the ANN parity check; run `ml eval retrieval`)"
            )
        run_id, config_name, search_mode, run_ef = pick
        parity = ParityEntry(
            run_id=run_id,
            config_name=config_name,
            search_mode=search_mode,
            ef_search=run_ef if search_mode == "hnsw" and run_ef else DEFAULT_PARITY_EF,
            k=PARITY_K,
        )

        params = {
            "corpora": [c.id for c in corpora],
            "served": served_id,
            "embedder": embedder_id,
            "set_id": set_id,
        }
        files = []
        for table in TABLES:
            files.append(_copy_table(conn, table, template_columns(conn, table), params, tmp))
            log.info('{"event": "bundle_export_table", "table": "%s"}', table)
        conn.rollback()

        n_runs = next(f.rows for f in files if f.table == "eval_run")
        license_text, notice_text = license_texts(dataset_revision, [c.subset for c in corpora])
        manifest = Manifest(
            format=FORMAT,
            format_version=FORMAT_VERSION,
            created_at=datetime.now(UTC).replace(microsecond=0).isoformat(),
            code_version=code_version(),
            migration_version=migration,
            postgres=versions["postgres"] or "unknown",
            pgvector=versions["pgvector"] or "unknown",
            served_subset=subset,
            corpora=corpora,
            embedding_set=EmbeddingSetEntry(
                id=set_id,
                embedder=embedder_id,
                embeddings_hash=emb_hash,
                question_embeddings_hash=q_hash,
                n_vectors=n_vec,
                n_question_vectors=n_qvec,
                m=int(index_params.get("m", 16)),
                ef_construction=int(index_params.get("ef_construction", 64)),
            ),
            parity=parity,
            runs=n_runs,
            files=files,
            license=LicenseEntry(
                spdx=HOTPOTQA_LICENSE.spdx,
                attribution=HOTPOTQA_LICENSE.attribution,
                source_url=HOTPOTQA_LICENSE.source_url,
                modified=MODIFIED,
            ),
        )
        written = write_bundle(
            out, manifest, {f.table: tmp / f.name for f in files}, license_text, notice_text
        )
    finally:
        conn.rollback()
        shutil.rmtree(tmp, ignore_errors=True)
    return {
        **written,
        "served_subset": subset,
        "corpora": [c.model_dump() for c in corpora],
        "embedder": embedder_id,
        "parity": parity.model_dump(),
        "runs": n_runs,
        "migration_version": migration,
        "files": {
            f.table: {"rows": f.rows, "bytes": f.bytes, "raw_bytes": f.raw_bytes} for f in files
        },
        "seconds": round(time.perf_counter() - t0, 2),
        "container_mem_peak_mb": cgroup_mem_peak_mb(),
    }
