"""Release bundle round trip on the `ci` subset (ADR-022, ADR-051; threat model DB-4, SQL-2,
CFG-5): export from `rag`, import into rag_rN, verify, activate, serve, roll back.

Vectors are the synthetic embedder's (no model files), the parity reference is a stored
dense HNSW run made here, plus an fts run for the FTS replay. The module restores the
shared state at the end: runtime roles back on `rag`, every release schema dropped (the
release log rows stay, as in production).
"""

from __future__ import annotations

import json
from pathlib import Path

import psycopg
import pytest
from pgvector.psycopg import register_vector

from rag_eval_ml.bundle import release, sqlid, verify
from rag_eval_ml.bundle.archive import BundleRefused, open_bundle, write_bundle
from rag_eval_ml.bundle.export import ExportError, export_bundle, license_texts
from rag_eval_ml.bundle.manifest import FileEntry
from rag_eval_ml.eval.config import RetrievalConfig
from rag_eval_ml.eval.runner import run_retrieval_eval
from rag_eval_ml.retrieval.corpus import check_dense_ready, resolve_corpus
from rag_eval_ml.retrieval.dense import dense_search
from rag_eval_ml.retrieval.fts import fts_search

from .conftest import connect
from .synthetic import SYNTH, ops_vec_conn

DENSE = RetrievalConfig(
    name="dense:synthetic-hnsw",
    retriever="dense",
    embedder="synthetic",
    search_mode="hnsw",
    ef_search=200,
)
FTS = RetrievalConfig(name="fts", retriever="fts", search_mode="fts")


def _ops() -> psycopg.Connection:
    conn = connect("ops", autocommit=False)
    register_vector(conn)
    return conn


def _commit_sha(releases: Path, sha: str, name: str) -> None:
    releases.mkdir(exist_ok=True)
    with (releases / "test.sha256").open("a", encoding="utf-8") as fh:
        fh.write(f"{sha}  {name}\n")


def _export(tmp: Path, releases: Path, name: str, **kw) -> dict:
    with _ops() as conn:
        out = export_bundle(conn, tmp / name, "ci", SYNTH.id, **kw)
    _commit_sha(releases, out["sha256"], name)
    return out


def _schemas() -> set[str]:
    with connect("ml_ro") as conn:
        return {
            r[0]
            for r in conn.execute(
                "SELECT nspname FROM pg_namespace WHERE nspname ~ '^rag_r[0-9]+$'"
            ).fetchall()
        }


def _role_paths() -> dict[str, str]:
    with _ops() as conn:
        return release.status(conn)["runtime_search_path"]


def _release_row(schema: str) -> tuple:
    with connect("ops") as conn:
        return conn.execute(
            "SELECT status, imported_by, db_user, bundle_sha256, report FROM public.release "
            "WHERE schema_name = %s",
            (schema,),
        ).fetchone()


@pytest.fixture(scope="module")
def runs(embedded):
    """A stored dense HNSW run (the parity reference) and an fts run on ci."""
    mp = pytest.MonkeyPatch()
    from rag_eval_ml.embedders.registry import REGISTRY

    mp.setitem(REGISTRY, "synthetic", SYNTH)
    try:
        with ops_vec_conn(autocommit=True) as conn:
            dense = run_retrieval_eval(conn, DENSE, "ci")
            fts = run_retrieval_eval(conn, FTS, "ci")
        yield {"dense": dense.run_id, "fts": fts.run_id}
    finally:
        mp.undo()


@pytest.fixture(scope="module")
def area(tmp_path_factory, runs):
    """Bundle dir + releases dir; restores the runtime roles and drops every release
    schema at the end of the module."""
    tmp = tmp_path_factory.mktemp("bundles")
    releases = tmp / "releases"
    releases.mkdir()
    first = _export(tmp, releases, "ci-r1.tar")
    yield {"tmp": tmp, "releases": releases, "first": first}
    with _ops() as conn:
        release.activate(conn, "rag", "pytest")
        for schema in sorted(_schemas()):
            conn.execute("SELECT public.release_drop_schema(%s)", (schema,))
        conn.commit()
    assert _role_paths() == {"api_ro": "rag, public", "ml_ro": "rag, public"}


def _import(area, out, **kw):
    with _ops() as conn:
        return release.import_bundle(
            conn, Path(out["path"]), out["sha256"], "pytest", releases_dir=area["releases"], **kw
        )


# --- export ----------------------------------------------------------------------------------


def test_export_ships_one_corpus_one_embedder_and_the_complete_runs(area, runs, embedded):
    out = area["first"]
    with open_bundle(Path(out["path"]), out["sha256"], area["releases"]) as b:
        m = b.manifest
        assert m.served_subset == "ci" and [c.subset for c in m.corpora] == ["ci"]
        assert m.embedding_set.embedder == SYNTH.id
        assert m.parity.run_id == str(runs["dense"]) and m.parity.search_mode == "hnsw"
        assert "CC BY-SA 4.0" in b.notice_text and "deduplicated" in b.notice_text
        rows = {f.table: f.rows for f in m.files}
        assert [f.table for f in m.files] == list(sqlid.TABLES)
        assert "tsv" not in m.file("chunk").columns  # generated: rebuilt by the importer
    with connect("ops") as conn:
        cid = embedded["corpus_id"]
        n_chunks, n_runs = conn.execute(
            "SELECT (SELECT count(*) FROM chunk WHERE corpus_id = %(c)s), "
            "(SELECT count(*) FROM eval_run WHERE corpus_id = %(c)s AND status = 'complete')",
            {"c": cid},
        ).fetchone()
    assert rows["chunk"] == n_chunks and rows["chunk_embedding"] == n_chunks
    assert rows["embedder"] == 1 and rows["embedding_set"] == 1
    assert rows["eval_run"] == n_runs
    assert Path(out["path"] + ".sha256").read_text().split() == [out["sha256"], "ci-r1.tar"]


def test_export_refuses_to_overwrite_and_needs_a_parity_run(area, tmp_path):
    with _ops() as conn, pytest.raises(ExportError, match="never overwritten"):
        export_bundle(conn, Path(area["first"]["path"]), "ci", SYNTH.id)
    with _ops() as conn, pytest.raises(ExportError, match="dense"):
        no_run = "00000000-0000-4000-8000-000000000000"
        export_bundle(conn, tmp_path / "x.tar", "ci", SYNTH.id, parity_run=no_run)
    assert not (tmp_path / "x.tar").exists() and list(tmp_path.iterdir()) == []


def test_the_python_table_list_is_the_database_one(area):
    with connect("ops") as conn:
        assert tuple(conn.execute("SELECT public.release_tables()").fetchone()[0]) == sqlid.TABLES


def test_corpus_hash_recomputed_from_rows_equals_the_ingest_hash(ingest_report, embedded):
    with connect("ops") as conn:
        recomputed = verify.corpus_hash_from_db(conn, embedded["corpus_id"])
    assert recomputed == ingest_report["corpus_hash"]


# --- import, activate, serve -----------------------------------------------------------------


def test_import_verifies_activates_and_the_runtime_roles_read_the_release(area, embedded):
    before = _schemas()
    rep = _import(area, area["first"])
    schema = rep["schema"]
    assert sqlid.RELEASE_SCHEMA_RE.fullmatch(schema) and schema not in before
    assert rep["skipped"] is None
    checks = rep["checks"]
    assert checks["corpus_hashes"] == "ok" and checks["embeddings_hashes"] == "ok"
    assert checks["ann_parity"]["mean_overlap"] >= verify.PARITY_MIN_OVERLAP
    assert checks["ann_parity"]["n_questions"] == 100
    assert checks["fts"]["replay"]["identical_top_k"] == checks["fts"]["replay"]["n_questions"]
    assert checks["indexes"]["hnsw"] == 1 and checks["indexes"]["gin"] == 1
    assert rep["activation"] == {"active": schema, "previous": None, "changed": True}
    status, by, db_user, bundle_sha, report = _release_row(schema)
    assert (status, by, db_user, bundle_sha) == ("active", "pytest", "ops", area["first"]["sha256"])
    assert report["ann_parity"]["mean_overlap"] == checks["ann_parity"]["mean_overlap"]
    assert _role_paths() == {"api_ro": f"{schema}, public", "ml_ro": f"{schema}, public"}

    # A new ml_ro connection serves the release exactly like `rag`: same corpus id and
    # hash, same fts and dense results, the HNSW index found through search_path.
    with connect("ml_ro") as conn:
        register_vector(conn)
        assert conn.execute("SHOW search_path").fetchone()[0] == f"{schema}, public"
        corpus = resolve_corpus(conn, "ci")
        check_dense_ready(conn, corpus, SYNTH.id)  # set ready, one set, index present
        q, vec = conn.execute(
            "SELECT q.text, qe.embedding FROM question q JOIN question_embedding qe "
            "ON qe.question_id = q.id ORDER BY q.id LIMIT 1"
        ).fetchone()
        rel_fts = [h.chunk_id for h in fts_search(conn, q, 10, 32, corpus_id=corpus.id)]
        hits = dense_search(conn, SYNTH.id, vec, 10, corpus.id, mode="hnsw", ef_search=200)
        rel_dense = [h.chunk_id for h in hits]
    with connect("ops") as conn:  # ops still reads the template `rag`
        register_vector(conn)
        assert conn.execute("SHOW search_path").fetchone()[0] == "rag, public"
        assert resolve_corpus(conn, "ci") == corpus
        assert [h.chunk_id for h in fts_search(conn, q, 10, 32, corpus_id=corpus.id)] == rel_fts
        exact = [h.chunk_id for h in dense_search(conn, SYNTH.id, vec, 10, corpus.id)]
    assert len(set(rel_dense) & set(exact)) >= 9
    with connect("api_ro") as conn:
        assert conn.execute("SELECT count(*) FROM question").fetchone()[0] == 100
        # The operational table is still found in public.
        conn.execute("INSERT INTO request_timing (config, k, status) VALUES ('fts', 1, 'ok')")


def test_a_second_import_of_the_same_bundle_is_a_no_op(area):
    before = _schemas()
    rep = _import(area, area["first"])
    assert rep["skipped"] == "already imported (active)"
    assert rep["activation"]["changed"] is False
    assert _schemas() == before


def test_the_active_release_is_read_only_for_everyone(area):
    schema = _role_paths()["ml_ro"].split(",")[0]
    for role in ("ops", "api_ro", "ml_ro"):
        with connect(role) as conn:
            with pytest.raises(psycopg.errors.InsufficientPrivilege):
                conn.execute(f'DELETE FROM "{schema}".eval_run')
            with pytest.raises(psycopg.errors.InsufficientPrivilege):
                conn.execute(
                    f'INSERT INTO "{schema}".embedder (id, hf_repo, hf_revision, dims, '
                    "query_prefix, doc_prefix, normalize, max_tokens, pooling, runtime, artifact, "
                    "artifact_sha256) VALUES ('x', 'x', repeat('0', 40), 384, '', '', true, 1, "
                    "'x', 'synthetic', 'x', repeat('0', 64))"
                )
    with connect("ops") as conn, pytest.raises(psycopg.errors.ObjectInUse):
        conn.execute("SELECT public.release_drop_schema(%s)", (schema,))


# --- failures leave nothing behind -----------------------------------------------------------


def _repack(area, name: str, table: str, mutate, **manifest_changes) -> dict:
    """A copy of the first bundle with one table's CSV rewritten (hashes recomputed, so it
    passes every file check) and/or manifest fields changed; committed like a real one.
    created_at changes, so even an unchanged copy has a new manifest sha256 (= a new
    release for the idempotency key)."""
    import gzip
    import hashlib
    from datetime import UTC, datetime

    manifest_changes.setdefault("created_at", datetime.now(UTC).isoformat())
    tmp = area["tmp"] / f"{name}.parts"
    tmp.mkdir()
    src = area["first"]
    with open_bundle(Path(src["path"]), src["sha256"], area["releases"]) as b:
        files, paths = [], {}
        for f in b.manifest.files:
            raw = b"".join(b.raw_chunks(f.table))
            if f.table == table:
                raw = mutate(raw)
            gz = gzip.compress(raw, mtime=0)
            p = tmp / f.name
            p.write_bytes(gz)
            changed = {
                "bytes": len(gz),
                "sha256": hashlib.sha256(gz).hexdigest(),
                "raw_bytes": len(raw),
                "raw_sha256": hashlib.sha256(raw).hexdigest(),
            }
            files.append(FileEntry(**{**f.model_dump(), **changed}))
            paths[f.table] = p
        manifest = b.manifest.model_copy(update={"files": files, **manifest_changes})
        lic, notice = license_texts("rev", ["ci"])
    out = write_bundle(area["tmp"] / name, manifest, paths, lic, notice)
    _commit_sha(area["releases"], out["sha256"], name)
    return out


def _events(schema: str) -> list[str]:
    sql = "SELECT event FROM public.release_event WHERE schema_name = %s ORDER BY id"
    with connect("ops") as conn:
        return [r[0] for r in conn.execute(sql, (schema,))]


def test_a_load_that_fails_halfway_leaves_no_schema_and_a_failed_row(area):
    """chunk rows pointing at a document that does not exist: COPY succeeds for every
    table, the foreign keys added after the load fail. The whole transaction goes."""
    paths_before, schemas_before = _role_paths(), _schemas()

    def orphan(raw: bytes) -> bytes:
        first, rest = raw.split(b"\n", 1)
        cols = first.split(b",")
        cols[2] = b"999999999"  # document_id
        return b",".join(cols) + b"\n" + rest

    bad = _repack(area, "orphan.tar", "chunk", orphan)
    with pytest.raises(psycopg.errors.ForeignKeyViolation):
        _import(area, bad)
    assert _schemas() == schemas_before
    assert _role_paths() == paths_before
    with connect("ops") as conn:
        schema, status, report = conn.execute(
            "SELECT schema_name, status, report FROM public.release WHERE bundle_sha256 = %s",
            (bad["sha256"],),
        ).fetchone()
    assert status == "failed" and "foreign key" in report["error"]
    assert _events(schema) == ["import_started", "import_failed"]


def test_a_failed_verification_leaves_no_schema(area, monkeypatch):
    schemas_before, paths_before = _schemas(), _role_paths()
    bad = _repack(area, "strict.tar", "corpus", lambda raw: raw)
    monkeypatch.setattr(verify, "PARITY_MIN_OVERLAP", 1.01)
    with pytest.raises(verify.VerificationError, match="ANN parity"):
        _import(area, bad)
    assert _schemas() == schemas_before and _role_paths() == paths_before


def test_tampered_rows_with_recomputed_file_hashes_fail_the_corpus_hash(area):
    """A bundle rebuilt with a changed answer: every file check passes (the attacker
    recomputed them and the sha256 was committed), the recomputed corpus_hash does not."""
    import csv
    import io

    def change_first_answer(raw: bytes) -> bytes:
        first, rest = raw.split(b"\n", 1)  # ci questions have no newline in their text
        (row,) = csv.reader(io.StringIO(first.decode()))
        row[4] = row[4] + " (tampered)"  # id, corpus_id, external_id, text, answer, ...
        buf = io.StringIO()
        csv.writer(buf, quoting=csv.QUOTE_ALL, lineterminator="\n").writerow(row)
        return buf.getvalue().encode() + rest

    schemas_before = _schemas()
    bad = _repack(area, "answer.tar", "question", change_first_answer)
    with pytest.raises(verify.VerificationError, match="corpus_hash"):
        _import(area, bad)
    assert _schemas() == schemas_before


def test_a_bundle_from_another_migration_is_refused_before_any_row(area):
    with connect("ops") as conn:
        n_before = conn.execute("SELECT count(*) FROM public.release").fetchone()[0]
    bad = _repack(area, "old.tar", "corpus", lambda raw: raw, migration_version="20261206110000")
    with pytest.raises(BundleRefused) as exc:
        _import(area, bad)
    assert exc.value.reason == "migration_mismatch"
    with connect("ops") as conn:
        assert conn.execute("SELECT count(*) FROM public.release").fetchone()[0] == n_before


def test_an_abandoned_import_is_dropped_by_the_next_one(area):
    """A run killed between its release row and its commit leaves `importing` (and, if
    killed after a partial manual step, a schema). The next import cleans both up."""
    with connect("ops", autocommit=False) as conn:
        schema = conn.execute(
            "INSERT INTO public.release (id, schema_name, manifest_sha256, bundle_sha256, "
            "subset, corpus_hash, imported_by) SELECT n, 'rag_r' || n, repeat('f', 64), "
            "repeat('f', 64), 'ci', 'x', 'crashed' FROM nextval('public.release_id_seq') n "
            "RETURNING schema_name"
        ).fetchone()[0]
        conn.execute("SELECT public.release_create_schema(%s)", (schema,))
        conn.commit()
    assert schema in _schemas()
    second = _repack(area, "after-crash.tar", "corpus", lambda raw: raw)
    rep = _import(area, second, activate=False)
    assert rep["abandoned_dropped"] == [schema]
    assert schema not in _schemas()
    assert _release_row(schema)[0] == "failed"
    assert _release_row(rep["schema"])[0] == "ready"


# --- activation, rollback, prune --------------------------------------------------------------


def test_activate_rollback_and_prune(area):
    first = _role_paths()["ml_ro"].split(",")[0]
    r2 = _import(area, _repack(area, "r2.tar", "corpus", lambda raw: raw))["schema"]
    assert _release_row(first)[0] == "inactive" and _release_row(r2)[0] == "active"
    r3 = _import(area, _repack(area, "r3.tar", "corpus", lambda raw: raw))["schema"]
    # Keep the active release and the one before it; the first one is dropped.
    assert _release_row(first)[0] == "dropped" and first not in _schemas()
    assert _release_row(r2)[0] == "inactive" and r2 in _schemas()
    with _ops() as conn:
        back = release.rollback(conn, "pytest")
    assert back == {"active": r2, "previous": r3, "changed": True}
    assert _role_paths()["ml_ro"] == f"{r2}, public"
    assert _events(r2)[-1] == "activated" and _events(r3)[-1] == "deactivated"
    with _ops() as conn:
        rows = release.status(conn)["releases"]
    assert {r["schema"]: r["status"] for r in rows}[r3] == "inactive"


def test_only_finished_release_schemas_can_be_activated(area):
    with _ops() as conn:
        for target in ("pg_catalog", "public", "rag_r999999", "rag_r1; DROP SCHEMA rag"):
            with pytest.raises(release.ReleaseError):
                release.activate(conn, target, "pytest")
    with connect("ops") as conn:
        for target in ("pg_catalog", "public", "rag_r999999"):
            with pytest.raises(psycopg.errors.InvalidParameterValue):
                conn.execute("SELECT public.release_set_search_path(%s)", (target,))


# --- privileges of the release functions -------------------------------------------------------


@pytest.mark.parametrize("name", ["rag", "public", "rag_r0", "rag_r999999", "x; DROP SCHEMA rag"])
def test_ops_can_create_only_the_schema_of_a_release_being_imported(area, name):
    with connect("ops") as conn, pytest.raises(psycopg.errors.InvalidParameterValue):
        conn.execute("SELECT public.release_create_schema(%s)", (name,))


def test_ops_still_has_no_ddl_of_its_own(area):
    with connect("ops") as conn:
        for sql in (
            "CREATE SCHEMA rag_r424242",
            "ALTER ROLE ml_ro SET search_path = public",
            "DROP SCHEMA rag CASCADE",
        ):
            with pytest.raises(psycopg.errors.InsufficientPrivilege):
                conn.execute(sql)


@pytest.mark.parametrize("role", ["api_ro", "ml_ro"])
def test_runtime_roles_cannot_call_release_functions_or_read_the_log(area, role):
    with connect(role) as conn:
        for sql, args in (
            ("SELECT public.release_set_search_path(%s)", ("rag",)),
            ("SELECT public.release_create_schema(%s)", ("rag_r1",)),
            ("SELECT public.release_drop_schema(%s)", ("rag_r1",)),
            ("SELECT count(*) FROM public.release", None),
        ):
            with pytest.raises(psycopg.errors.InsufficientPrivilege):
                conn.execute(sql, args)


def test_ops_cannot_forge_who_or_when_in_the_log(area):
    with connect("ops") as conn:
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            conn.execute("UPDATE public.release SET imported_by = 'someone', db_user = 'x'")
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            conn.execute("DELETE FROM public.release_event")
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            conn.execute(
                "INSERT INTO public.release_event (schema_name, event, actor, db_user) "
                "VALUES ('rag', 'activated', 'x', 'postgres')"
            )


def test_status_reports_every_release_as_json(area):
    with _ops() as conn:
        out = release.status(conn)
    json.dumps(out, default=str)
    assert set(out["runtime_search_path"]) == {"api_ro", "ml_ro"}
