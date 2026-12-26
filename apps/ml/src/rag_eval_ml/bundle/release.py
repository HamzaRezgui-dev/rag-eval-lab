"""`ml bundle import | activate | rollback | status` (ml image, role ops, psycopg only).

Import (threat model DB-4, ADR-022, system-design 6.5):
0. archive.open_bundle(): committed sha256, file sha256, tar members, manifest; then
   every data file is streamed once (sizes, gzip and raw sha256, decompression cap).
   Nothing touches the database before this passed.
1. One import at a time (advisory lock). The migration version must equal the
   manifest's, and each table's columns in the template must equal the manifest's.
2. Idempotent by manifest sha256: a bundle already imported (ready, active or
   inactive) is not imported again. A release row left in `importing` by a killed run
   is marked failed and its schema dropped.
3. A release row (status importing, who, bundle and manifest sha256) is committed, then
   ONE transaction creates rag_rN (public.release_create_schema), loads every table
   with client-side COPY FROM STDIN (the second streamed pass, same checks), adds
   foreign keys, builds HNSW and ANALYZEs (public.release_finish_schema), verifies
   (row counts, corpus hashes, embeddings hashes, ANN parity against a stored run, FTS
   replay and smoke) and marks the release ready. Any failure rolls the whole
   transaction back, so no half-imported schema can exist; the row is marked failed
   with the reason.
4. Activation (unless --no-activate): one transaction calls
   public.release_set_search_path (ALTER ROLE api_ro/ml_ro SET search_path) and moves
   the statuses; new connections use the release, pools roll over within their 60 s
   max lifetime. Then releases older than the previous one are dropped, except those
   deactivated less than PRUNE_GRACE ago (pooled connections may still read them); a
   later activation drops them.
   A retried import never replaces a later decision (ADR-051 amendment 2026-12-24): a
   bundle goes live through `import` at most once, and only if nothing else was activated
   after it was imported (or, if it never finished loading, after its first attempt
   started). Otherwise ReleaseError names the explicit `bundle activate`. An
   import whose activation failed or was interrupted is still `ready`: retrying it
   activates it.
Rollback = activate a named release that was live before; a no-op if it is active already.
"""

from __future__ import annotations

import json
import logging
import re
import time
from pathlib import Path
from typing import Any

from psycopg import Connection, errors
from psycopg.types.json import Jsonb

from rag_eval_ml.bundle import verify
from rag_eval_ml.bundle.archive import Bundle, BundleRefused, open_bundle
from rag_eval_ml.bundle.sqlid import (
    TEMPLATE_SCHEMA,
    check_release_schema,
    count_rows_sql,
    import_copy_sql,
)
from rag_eval_ml.runinfo import cgroup_mem_peak_mb

log = logging.getLogger("rag_eval_ml.bundle")

ACTOR_RE = re.compile(r"^[A-Za-z0-9._@-]{1,64}$")
ACTIVATABLE_RE = re.compile(r"^(rag|rag_r[1-9][0-9]{0,8})$")
LOCK_KEY = "rag-eval-lab:release-bundle"
PRUNE_GRACE = "2 minutes"  # api and ml pools keep a connection for up to 60 s
MAINTENANCE_WORK_MEM = "192MB"  # system-design 6.5; the db container has 768 MB

LOCK_SQL = "SELECT pg_try_advisory_lock(hashtext(%(key)s::text))"
UNLOCK_SQL = "SELECT pg_advisory_unlock(hashtext(%(key)s::text))"
MIGRATION_SQL = "SELECT max(version)::text FROM public.schema_migrations"
COLUMNS_SQL = """
SELECT a.attname FROM pg_attribute a
WHERE a.attrelid = to_regclass(%(rel)s::text) AND a.attnum > 0 AND NOT a.attisdropped
  AND a.attgenerated = ''
ORDER BY a.attnum
"""
DONE_SQL = """
SELECT schema_name, status FROM public.release
WHERE manifest_sha256 = %(manifest)s::text AND status IN ('ready', 'active', 'inactive')
ORDER BY id DESC LIMIT 1
"""
ABANDONED_SQL = "SELECT schema_name FROM public.release WHERE status = 'importing' ORDER BY id"
INSERT_RELEASE_SQL = """
INSERT INTO public.release (id, schema_name, manifest_sha256, bundle_sha256, subset,
                            corpus_hash, imported_by, report)
SELECT n, 'rag_r' || n, %(manifest)s::text, %(bundle)s::text, %(subset)s::text,
       %(corpus_hash)s::text, %(actor)s::text, %(report)s::jsonb
FROM nextval('public.release_id_seq') AS n
RETURNING schema_name
"""
EVENT_SQL = """
INSERT INTO public.release_event (schema_name, event, actor, detail)
VALUES (%(schema)s::text, %(event)s::text, %(actor)s::text, %(detail)s::jsonb)
"""
FAILED_SQL = """
UPDATE public.release SET status = 'failed', report = report || %(report)s::jsonb
WHERE schema_name = %(schema)s::text AND status = 'importing'
"""
READY_SQL = """
UPDATE public.release SET status = 'ready', ready_at = now(), report = report || %(report)s::jsonb
WHERE schema_name = %(schema)s::text AND status = 'importing'
"""
CREATE_SQL = "SELECT public.release_create_schema(%(schema)s::text)"
FINISH_SQL = """
SELECT public.release_finish_schema(%(schema)s::text, %(embedder)s::text, %(m)s::int,
                                    %(efc)s::int)
"""
DROP_SQL = "SELECT public.release_drop_schema(%(schema)s::text)"
SET_PATH_SQL = "SELECT set_config('search_path', %(path)s::text, true)"
SET_MWM_SQL = "SELECT set_config('maintenance_work_mem', %(mwm)s::text, true)"
SWITCH_SQL = "SELECT public.release_set_search_path(%(schema)s::text)"
STATUS_OF_SQL = "SELECT status FROM public.release WHERE schema_name = %(schema)s::text"
DEACTIVATE_SQL = """
UPDATE public.release SET status = 'inactive', deactivated_at = now()
WHERE status = 'active' RETURNING schema_name
"""
ACTIVATE_SQL = """
UPDATE public.release SET status = 'active', activated_at = now()
WHERE schema_name = %(schema)s::text
"""
ACTIVE_SQL = "SELECT schema_name FROM public.release WHERE status = 'active'"
# The same bundle may have several rows (dropped, then imported again).
WAS_LIVE_SQL = """
SELECT schema_name FROM public.release
WHERE manifest_sha256 = %(manifest)s::text AND activated_at IS NOT NULL
ORDER BY activated_at DESC LIMIT 1
"""
# Event ids follow the order of the switches: every writer holds the advisory lock.
ACTIVATED_SINCE_SQL = """
SELECT schema_name FROM public.release_event
WHERE event = 'activated' AND id > (
  SELECT max(id) FROM public.release_event
  WHERE schema_name = %(schema)s::text AND event = 'imported')
ORDER BY id DESC LIMIT 1
"""
# For a bundle with no imported release: anything activated since its first attempt?
ACTIVATED_SINCE_START_SQL = """
SELECT schema_name FROM public.release_event
WHERE event = 'activated' AND id > (
  SELECT min(e.id) FROM public.release_event e
  JOIN public.release r USING (schema_name)
  WHERE r.manifest_sha256 = %(manifest)s::text AND e.event = 'import_started')
ORDER BY id DESC LIMIT 1
"""
# The grace period is outside the subquery: the rollback target is chosen first, then the
# older ones are filtered.
PRUNE_CANDIDATES_SQL = """
SELECT schema_name FROM (
  SELECT schema_name, deactivated_at FROM public.release
  WHERE status = 'inactive' ORDER BY deactivated_at DESC NULLS LAST, id DESC OFFSET 1
) AS older
WHERE deactivated_at IS NULL OR deactivated_at <= now() - %(grace)s::interval
"""
DROPPED_SQL = """
UPDATE public.release SET status = 'dropped' WHERE schema_name = %(schema)s::text
"""
LIST_SQL = """
SELECT schema_name, status, subset, bundle_sha256, manifest_sha256, imported_by, db_user,
       created_at, ready_at, activated_at, deactivated_at
FROM public.release ORDER BY id
"""
ROLE_PATHS_SQL = """
SELECT r.rolname, c.setting
FROM pg_db_role_setting s
JOIN pg_roles r ON r.oid = s.setrole, unnest(s.setconfig) AS c(setting)
WHERE r.rolname IN ('api_ro', 'ml_ro') AND starts_with(c.setting, 'search_path=')
ORDER BY r.rolname
"""
CORPUS_STATUS_SQL = "SELECT corpus_hash, status, subset FROM corpus WHERE id = %(id)s::int"
EMBEDDING_SET_SQL = """
SELECT id, status, embeddings_hash, question_embeddings_hash, n_vectors, n_question_vectors
FROM embedding_set WHERE corpus_id = %(corpus_id)s::int AND embedder_id = %(embedder_id)s::text
"""
SETS_COUNT_SQL = "SELECT count(*), count(DISTINCT embedder_id) FROM embedding_set"


class ReleaseError(Exception):
    """An import, activation or rollback that cannot proceed (not a bundle refusal)."""


def check_actor(actor: str) -> str:
    if not isinstance(actor, str) or not ACTOR_RE.fullmatch(actor):
        raise ReleaseError("--by must be 1 to 64 characters of [A-Za-z0-9._@-]")
    return actor


def _event(conn: Connection, schema: str, event: str, actor: str, **detail: Any) -> None:
    conn.execute(
        EVENT_SQL, {"schema": schema, "event": event, "actor": actor, "detail": Jsonb(detail)}
    )


def _lock(conn: Connection) -> None:
    if not conn.execute(LOCK_SQL, {"key": LOCK_KEY}).fetchone()[0]:
        raise ReleaseError("another bundle import or activation is running")
    conn.commit()


def _unlock(conn: Connection) -> None:
    if conn.closed:  # connection lost: the server released the lock with the session
        return
    conn.rollback()
    conn.execute(UNLOCK_SQL, {"key": LOCK_KEY})
    conn.commit()


def _check_compatible(conn: Connection, bundle: Bundle) -> None:
    m = bundle.manifest
    version = conn.execute(MIGRATION_SQL).fetchone()[0]
    if version != m.migration_version:
        raise BundleRefused(
            "migration_mismatch",
            f"bundle exported at migration {m.migration_version}, database is at {version}",
        )
    for f in m.files:
        cols = [r[0] for r in conn.execute(COLUMNS_SQL, {"rel": f"{TEMPLATE_SCHEMA}.{f.table}"})]
        if cols != f.columns:
            raise BundleRefused("columns_mismatch", f"{f.table}: {f.columns} vs {cols}")
    conn.rollback()


def _drop_abandoned(conn: Connection, actor: str) -> list[str]:
    dropped = []
    for (schema,) in conn.execute(ABANDONED_SQL).fetchall():
        conn.execute(DROP_SQL, {"schema": schema})
        conn.execute(FAILED_SQL, {"schema": schema, "report": Jsonb({"error": "abandoned"})})
        _event(conn, schema, "import_failed", actor, error="abandoned (found in importing)")
        dropped.append(schema)
    conn.commit()
    return dropped


def _load(conn: Connection, bundle: Bundle, schema: str) -> dict[str, int]:
    loaded = {}
    with conn.cursor() as cur:
        for f in bundle.manifest.files:
            t0 = time.perf_counter()
            with cur.copy(import_copy_sql(schema, f.table, f.columns)) as copy:
                for chunk in bundle.raw_chunks(f.table):
                    copy.write(chunk)
            n = conn.execute(count_rows_sql(schema, f.table)).fetchone()[0]
            if n != f.rows:
                raise verify.VerificationError(f"{f.table}: {n} rows loaded, manifest {f.rows}")
            loaded[f.table] = round((time.perf_counter() - t0) * 1000)
    return loaded


def _verify(conn: Connection, bundle: Bundle, schema: str) -> dict[str, Any]:
    m = bundle.manifest
    es = m.embedding_set
    served = m.served
    out: dict[str, Any] = {}
    for c in m.corpora:
        row = conn.execute(CORPUS_STATUS_SQL, {"id": c.id}).fetchone()
        if row is None or row[0] != c.corpus_hash or row[1] != "ready" or row[2] != c.subset:
            raise verify.VerificationError(f"corpus {c.subset!r} row differs from the manifest")
        if verify.corpus_hash_from_db(conn, c.id) != c.corpus_hash:
            raise verify.VerificationError(f"corpus {c.subset!r}: recomputed corpus_hash differs")
    out["corpus_hashes"] = "ok"
    sets, embedders = conn.execute(SETS_COUNT_SQL).fetchone()
    if (sets, embedders) != (1, 1):
        raise verify.VerificationError(f"{sets} embedding sets shipped, expected exactly 1")
    row = conn.execute(
        EMBEDDING_SET_SQL, {"corpus_id": served.id, "embedder_id": es.embedder}
    ).fetchone()
    expected = (
        es.id,
        "ready",
        es.embeddings_hash,
        es.question_embeddings_hash,
        es.n_vectors,
        es.n_question_vectors,
    )
    if row is None or tuple(row) != expected:
        raise verify.VerificationError("embedding_set row differs from the manifest")
    hashes = verify.vector_hashes_from_db(conn, served.id, es.embedder)
    got = (
        hashes["embeddings_hash"],
        hashes["question_embeddings_hash"],
        hashes["n_vectors"],
        hashes["n_question_vectors"],
    )
    if got != expected[2:]:
        raise verify.VerificationError("recomputed embeddings hashes differ from the manifest")
    out["embeddings_hashes"] = "ok"
    p = m.parity
    mode = verify.check_parity_run(conn, p.run_id, served.id, es.embedder, es.embeddings_hash)
    t0 = time.perf_counter()
    parity = verify.ann_parity(conn, p.run_id, served.id, es.embedder, p.ef_search, p.k)
    parity.update(reference_search_mode=mode, seconds=round(time.perf_counter() - t0, 2))
    out["ann_parity"] = parity
    if parity["mean_overlap"] < verify.PARITY_MIN_OVERLAP:
        raise verify.VerificationError(
            f"ANN parity {parity['mean_overlap']} below {verify.PARITY_MIN_OVERLAP}"
        )
    fts = verify.fts_check(conn, served.id)
    out["fts"] = fts
    replay = fts.get("replay")
    if replay and (replay["mean_overlap"] or 0) < verify.FTS_MIN_OVERLAP:
        raise verify.VerificationError(f"FTS replay overlap {replay['mean_overlap']} too low")
    smoke = fts["title_smoke"]
    if smoke["with_lexemes"] == 0 or smoke["matched"] != smoke["with_lexemes"]:
        raise verify.VerificationError(f"FTS title smoke failed: {smoke}")
    out["indexes"] = verify.index_counts(conn, schema)
    if out["indexes"].get("hnsw") != 1 or out["indexes"].get("gin") != 1:
        raise verify.VerificationError(f"unexpected indexes {out['indexes']}")
    return out


def _check_may_go_live(conn: Connection, manifest_sha256: str, done: tuple | None) -> None:
    """Refuse an import that would undo a later activation or rollback (a retry after a lost
    SSH session, an old command from the shell history). `done`: the imported release of
    this bundle (schema, status), None if it has to be loaded first."""
    if done is not None and done[1] == "active":
        return
    was_live = conn.execute(WAS_LIVE_SQL, {"manifest": manifest_sha256}).fetchone()
    if done is not None:
        since = conn.execute(ACTIVATED_SINCE_SQL, {"schema": done[0]}).fetchone()
    else:
        since = conn.execute(ACTIVATED_SINCE_START_SQL, {"manifest": manifest_sha256}).fetchone()
    if was_live is None and since is None:
        return
    row = conn.execute(ACTIVE_SQL).fetchone()
    active = row[0] if row else TEMPLATE_SCHEMA
    if done is None:
        why = (
            f"was live before as {was_live[0]}, since dropped"
            if was_live
            else f"was first tried before {since[0]} was activated and never finished loading"
        )
        raise ReleaseError(
            f"this bundle {why}; import does not put it live (active now: {active}). To serve "
            "it: `bundle import` with --no-activate, then `bundle activate` the new schema"
        )
    why = "was live before" if was_live else f"was imported before {since[0]} was activated"
    raise ReleaseError(
        f"{done[0]} is already imported ({done[1]}) and {why}; import does not put it live "
        f"(active now: {active}). To serve it: `bundle activate {done[0]} --by NAME`"
    )


def import_bundle(
    conn: Connection,
    path: Path,
    sha256: str,
    actor: str,
    releases_dir: Path | None = None,
    activate: bool = True,
) -> dict[str, Any]:
    """conn: ops, autocommit=False, pgvector registered."""
    check_actor(actor)
    t_start = time.perf_counter()
    with open_bundle(path, sha256, releases_dir) as bundle:
        t0 = time.perf_counter()
        raw = bundle.verify_files()
        report: dict[str, Any] = {
            "bundle_sha256": bundle.bundle_sha256,
            "manifest_sha256": bundle.manifest_sha256,
            "served_subset": bundle.manifest.served_subset,
            "preflight_seconds": round(time.perf_counter() - t0, 2),
            "raw_bytes": sum(raw.values()),
        }
        conn.rollback()
        _lock(conn)
        try:
            _check_compatible(conn, bundle)
            done = conn.execute(DONE_SQL, {"manifest": bundle.manifest_sha256}).fetchone()
            if activate:
                _check_may_go_live(conn, bundle.manifest_sha256, done)
            conn.rollback()
            if done is not None:
                schema, status = done
                report.update(schema=schema, skipped=f"already imported ({status})")
            else:
                report["abandoned_dropped"] = _drop_abandoned(conn, actor)
                schema = _import(conn, bundle, actor, report)
                report.update(schema=schema, skipped=None)
            if activate:
                report["activation"] = _activate(conn, schema, actor)
                report["pruned"] = _prune(conn, actor)
        finally:
            _unlock(conn)
    report["total_seconds"] = round(time.perf_counter() - t_start, 2)
    report["container_mem_peak_mb"] = cgroup_mem_peak_mb()  # ops has a 384 MB limit
    return report


def _import(conn: Connection, bundle: Bundle, actor: str, report: dict[str, Any]) -> str:
    m = bundle.manifest
    schema = conn.execute(
        INSERT_RELEASE_SQL,
        {
            "manifest": bundle.manifest_sha256,
            "bundle": bundle.bundle_sha256,
            "subset": m.served_subset,
            "corpus_hash": m.served.corpus_hash,
            "actor": actor,
            "report": Jsonb({"code_version": m.code_version, "created_at": m.created_at}),
        },
    ).fetchone()[0]
    check_release_schema(schema)
    _event(conn, schema, "import_started", actor, bundle_sha256=bundle.bundle_sha256)
    conn.commit()
    try:
        t0 = time.perf_counter()
        conn.execute(CREATE_SQL, {"schema": schema})
        conn.execute(SET_PATH_SQL, {"path": f"{schema}, public"})
        load_ms = _load(conn, bundle, schema)
        t1 = time.perf_counter()
        conn.execute(SET_MWM_SQL, {"mwm": MAINTENANCE_WORK_MEM})
        conn.execute(
            FINISH_SQL,
            {
                "schema": schema,
                "embedder": m.embedding_set.embedder,
                "m": m.embedding_set.m,
                "efc": m.embedding_set.ef_construction,
            },
        )
        t2 = time.perf_counter()
        checks = _verify(conn, bundle, schema)
        t3 = time.perf_counter()
        timings = {
            "load_seconds": round(t1 - t0, 2),
            "load_ms_per_table": load_ms,
            "finish_seconds": round(t2 - t1, 2),  # foreign keys, HNSW, ANALYZE
            "verify_seconds": round(t3 - t2, 2),
        }
        conn.execute(READY_SQL, {"schema": schema, "report": Jsonb({**checks, **timings})})
        _event(conn, schema, "imported", actor, **timings)
        conn.commit()
    except BaseException as exc:
        if conn.closed:  # connection lost: the next import cleans up the `importing` row
            raise
        conn.rollback()
        reason = getattr(exc, "reason", type(exc).__name__)
        conn.execute(DROP_SQL, {"schema": schema})  # nothing there after the rollback
        conn.execute(FAILED_SQL, {"schema": schema, "report": Jsonb({"error": str(exc)[:1000]})})
        _event(conn, schema, "import_failed", actor, reason=reason, error=str(exc)[:1000])
        conn.commit()
        raise
    report.update(checks=checks, timings=timings)
    log.info(json.dumps({"event": "bundle_imported", "schema": schema, **timings}, default=str))
    return schema


def _activate(conn: Connection, schema: str, actor: str) -> dict[str, Any]:
    if not ACTIVATABLE_RE.fullmatch(schema):
        raise ReleaseError(f"cannot activate {schema!r}")
    conn.rollback()
    if schema != TEMPLATE_SCHEMA:
        row = conn.execute(STATUS_OF_SQL, {"schema": schema}).fetchone()
        if row is None or row[0] not in ("ready", "active", "inactive"):
            raise ReleaseError(f"{schema} is not a ready release ({row[0] if row else 'unknown'})")
        if row[0] == "active":
            conn.rollback()
            return {"active": schema, "previous": None, "changed": False}
    try:
        conn.execute(SWITCH_SQL, {"schema": schema})
    except errors.UndefinedFunction:
        conn.rollback()
        raise ReleaseError(
            "public.release_set_search_path is missing: this database was initialized "
            "before 2026-12-22 (db/init/10-roles.sh creates it at first boot only)"
        ) from None
    previous = [r[0] for r in conn.execute(DEACTIVATE_SQL).fetchall()]
    for p in previous:
        _event(conn, p, "deactivated", actor, replaced_by=schema)
    if schema != TEMPLATE_SCHEMA:
        conn.execute(ACTIVATE_SQL, {"schema": schema})
    _event(conn, schema, "activated", actor, previous=previous[0] if previous else None)
    conn.commit()
    log.info(json.dumps({"event": "release_activated", "schema": schema, "previous": previous}))
    return {"active": schema, "previous": previous[0] if previous else None, "changed": True}


def _prune(conn: Connection, actor: str) -> list[str]:
    """Keep the active release and the one before it; drop older inactive ones, unless they
    were live within PRUNE_GRACE."""
    dropped = []
    for (schema,) in conn.execute(PRUNE_CANDIDATES_SQL, {"grace": PRUNE_GRACE}).fetchall():
        conn.execute(DROP_SQL, {"schema": schema})
        conn.execute(DROPPED_SQL, {"schema": schema})
        _event(conn, schema, "dropped", actor, reason="older than the previous release")
        dropped.append(schema)
    conn.commit()
    return dropped


def activate(conn: Connection, schema: str, actor: str) -> dict[str, Any]:
    check_actor(actor)
    conn.rollback()
    _lock(conn)
    try:
        out = _activate(conn, schema, actor)
        out["pruned"] = _prune(conn, actor) if schema != TEMPLATE_SCHEMA else []
        return out
    finally:
        _unlock(conn)


def rollback(conn: Connection, actor: str, to: str) -> dict[str, Any]:
    """Activate `to`, a release that was live before. The target is explicit, so a retry
    is a no-op: "the previous release" would name the bad one after the first run."""
    check_actor(actor)
    conn.rollback()
    _lock(conn)
    try:
        row = conn.execute(STATUS_OF_SQL, {"schema": to}).fetchone()
        conn.rollback()
        if row is None or row[0] not in ("active", "inactive"):
            raise ReleaseError(
                f"cannot roll back to {to!r} ({row[0] if row else 'unknown'}): only to a release "
                "that was live and is still kept (`bundle status`: inactive)"
            )
        return _activate(conn, to, actor)
    finally:
        _unlock(conn)


def status(conn: Connection) -> dict[str, Any]:
    conn.rollback()
    cols = [
        "schema",
        "status",
        "subset",
        "bundle_sha256",
        "manifest_sha256",
        "imported_by",
        "db_user",
        "created_at",
        "ready_at",
        "activated_at",
        "deactivated_at",
    ]
    releases = [dict(zip(cols, r, strict=True)) for r in conn.execute(LIST_SQL).fetchall()]
    paths = {role: setting.split("=", 1)[1] for role, setting in conn.execute(ROLE_PATHS_SQL)}
    conn.rollback()
    return {"releases": releases, "runtime_search_path": paths}
