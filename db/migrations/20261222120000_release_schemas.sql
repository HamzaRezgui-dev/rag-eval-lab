-- migrate:up
-- M5 release bundles (ADR-022 as amended 2026-12-22, ADR-051; threat model DB-4, SQL-2,
-- CFG-5, E8). Runs as rag_owner.
--
-- Production serves a release schema `rag_rN`: a copy of the corpus tables of the
-- template schema `rag` (which the migrations above create, and which stays empty in
-- production), filled by `ml bundle import` as `ops`, then made the runtime roles'
-- search_path. Dev and CI keep using `rag` itself; nothing here changes it.
--
-- `ops` still has no DDL of its own (DB-1). Everything an import needs is behind the
-- SECURITY DEFINER functions below, owned by rag_owner, each with a pinned search_path
-- and a schema name that must match ^rag_r[1-9][0-9]{0,8}$. Table names come from a fixed
-- list (never from a bundle). release_create_schema and release_finish_schema also need a
-- release row in status `importing`. release_drop_schema does not, because pruning drops
-- finished releases: it takes any existing release schema owned by rag_owner that is not
-- on a runtime role's search_path, so `ops` can also drop the rollback target.
-- The switch itself (ALTER ROLE api_ro/ml_ro SET search_path) needs CREATEROLE, which
-- rag_owner does not have: it is public.release_set_search_path(), owned by the NOLOGIN
-- role rag_release and created by db/init/10-roles.sh (first boot only).

-- The release log (CFG-5): who imported which bundle, when, what was verified. ---------
CREATE TABLE public.release (
  id              serial PRIMARY KEY,
  schema_name     text NOT NULL UNIQUE CHECK (schema_name = 'rag_r' || id),
  manifest_sha256 text NOT NULL CHECK (manifest_sha256 ~ '^[0-9a-f]{64}$'),
  bundle_sha256   text NOT NULL CHECK (bundle_sha256 ~ '^[0-9a-f]{64}$'),
  subset          text NOT NULL,
  corpus_hash     text NOT NULL,
  status          text NOT NULL DEFAULT 'importing'
                    CHECK (status IN ('importing', 'ready', 'active', 'inactive', 'failed',
                                      'dropped')),
  imported_by     text NOT NULL CHECK (imported_by ~ '^[A-Za-z0-9._@-]{1,64}$'),
  db_user         text NOT NULL DEFAULT session_user,
  created_at      timestamptz NOT NULL DEFAULT now(),
  ready_at        timestamptz,
  activated_at    timestamptz,
  deactivated_at  timestamptz,
  report          jsonb NOT NULL DEFAULT '{}'::jsonb
);
-- At most one active release.
CREATE UNIQUE INDEX release_one_active_idx ON public.release ((true)) WHERE status = 'active';
CREATE INDEX release_manifest_idx ON public.release (manifest_sha256);

-- Append-only event log: imports, failures, every activation and rollback, drops.
CREATE TABLE public.release_event (
  id          bigserial PRIMARY KEY,
  at          timestamptz NOT NULL DEFAULT now(),
  schema_name text NOT NULL CHECK (schema_name ~ '^rag(_r[1-9][0-9]{0,8})?$'),
  event       text NOT NULL CHECK (event IN ('import_started', 'imported', 'import_failed',
                                             'activated', 'deactivated', 'dropped')),
  actor       text NOT NULL CHECK (actor ~ '^[A-Za-z0-9._@-]{1,64}$'),
  db_user     text NOT NULL DEFAULT session_user,
  detail      jsonb NOT NULL DEFAULT '{}'::jsonb
);

-- Fixed lists (the Python side has the same constants; a test compares them). --------
CREATE FUNCTION public.release_tables()
RETURNS text[]
LANGUAGE sql IMMUTABLE PARALLEL SAFE
AS $fn$
  SELECT ARRAY['corpus', 'document', 'chunk', 'question', 'question_gold', 'embedder',
               'embedding_set', 'chunk_embedding', 'question_embedding', 'eval_run',
               'eval_result']::text[]
$fn$;

CREATE FUNCTION public.release_schema_name_ok(p_schema text)
RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE
AS $fn$
  SELECT coalesce(p_schema ~ '^rag_r[1-9][0-9]{0,8}$', false)
$fn$;

-- Shared guard: a valid name that belongs to a release row in status `importing`.
CREATE FUNCTION public.release_check_importing(p_schema text)
RETURNS void
LANGUAGE plpgsql STABLE
SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF NOT public.release_schema_name_ok(p_schema) THEN
    RAISE EXCEPTION 'invalid release schema name' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.release r
                 WHERE r.schema_name = p_schema AND r.status = 'importing') THEN
    RAISE EXCEPTION 'release % is not being imported', p_schema
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
END
$fn$;

-- 1. Create the empty release schema from the template ---------------------------------
-- Tables: LIKE rag.<t> INCLUDING ALL EXCLUDING DEFAULTS (columns incl. the generated tsv,
-- NOT NULL, CHECK, primary keys, unique constraints, the GIN and btree indexes,
-- comments). No defaults: a release is immutable and every row comes from the bundle
-- with its ids, so no sequence of `rag` is referenced. Foreign keys are added after the
-- load (release_finish_schema). HNSW indexes of the template (a dev database has them)
-- are dropped: the import builds its own after the load.
-- Functions called unqualified by ml-serve (or_tsquery, embedding_index_name) are copied
-- from the template's definition, so a release resolves them through search_path.
CREATE FUNCTION public.release_create_schema(p_schema text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
DECLARE
  t text;
  v_idx text;
  f record;
  n_fn int := 0;
BEGIN
  PERFORM public.release_check_importing(p_schema);
  EXECUTE format('CREATE SCHEMA %I', p_schema);
  EXECUTE format('REVOKE ALL ON SCHEMA %I FROM PUBLIC', p_schema);
  FOREACH t IN ARRAY public.release_tables() LOOP
    EXECUTE format('CREATE TABLE %I.%I (LIKE rag.%I INCLUDING ALL EXCLUDING DEFAULTS)',
                   p_schema, t, t);
  END LOOP;
  FOR v_idx IN
    SELECT i.relname
    FROM pg_index x
    JOIN pg_class i ON i.oid = x.indexrelid
    JOIN pg_class tb ON tb.oid = x.indrelid
    JOIN pg_am am ON am.oid = i.relam
    WHERE tb.relnamespace = to_regnamespace(p_schema) AND am.amname = 'hnsw'
  LOOP
    EXECUTE format('DROP INDEX %I.%I', p_schema, v_idx);
  END LOOP;
  FOR f IN
    SELECT p.oid, p.proname, l.lanname, p.provolatile, p.proisstrict, p.proparallel, p.prosrc
    FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
    WHERE p.pronamespace = 'rag'::regnamespace
      AND p.proname IN ('or_tsquery', 'embedding_index_name')
      AND NOT p.prosecdef AND l.lanname = 'sql' AND p.prosrc <> ''
    ORDER BY p.proname
  LOOP
    EXECUTE format('CREATE FUNCTION %I.%I(%s) RETURNS %s LANGUAGE sql %s %s %s AS %L',
      p_schema, f.proname, pg_get_function_arguments(f.oid), pg_get_function_result(f.oid),
      CASE f.provolatile WHEN 'i' THEN 'IMMUTABLE' WHEN 's' THEN 'STABLE' ELSE 'VOLATILE' END,
      CASE WHEN f.proisstrict THEN 'STRICT' ELSE 'CALLED ON NULL INPUT' END,
      CASE f.proparallel WHEN 's' THEN 'PARALLEL SAFE' WHEN 'r' THEN 'PARALLEL RESTRICTED'
                         ELSE 'PARALLEL UNSAFE' END,
      f.prosrc);
    n_fn := n_fn + 1;
  END LOOP;
  IF n_fn <> 2 THEN
    RAISE EXCEPTION 'template functions or_tsquery/embedding_index_name not found (% copied)', n_fn;
  END IF;
  EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA %I FROM PUBLIC', p_schema);
  EXECUTE format('GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA %I TO ops, api_ro, ml_ro', p_schema);
  -- ops loads the rows (client-side COPY FROM STDIN) and reads them back to verify.
  EXECUTE format('GRANT USAGE ON SCHEMA %I TO ops', p_schema);
  EXECUTE format('GRANT SELECT, INSERT ON ALL TABLES IN SCHEMA %I TO ops', p_schema);
END
$fn$;

-- 2. After the load: foreign keys, HNSW, ANALYZE, read-only grants -----------------------
-- Foreign keys are copied from the template's catalog (names, columns, ON DELETE), so a
-- release has the same integrity rules as `rag`; adding them validates every row.
-- The HNSW index gets the template's name rule (rag.embedding_index_name) so ml-serve
-- finds it through search_path; parameters bounded as in rag.build_embedding_index.
-- Afterwards ops can no longer write the schema; api_ro and ml_ro can read it.
CREATE FUNCTION public.release_finish_schema(p_schema text, p_embedder text, p_m int,
                                             p_ef_construction int)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET max_parallel_maintenance_workers = 0
AS $fn$
DECLARE
  r record;
  t text;
  v_cols text;
  v_refcols text;
  v_ok boolean;
  v_name text;
BEGIN
  PERFORM public.release_check_importing(p_schema);
  IF to_regnamespace(p_schema) IS NULL THEN
    RAISE EXCEPTION 'schema % does not exist', p_schema USING ERRCODE = 'invalid_parameter_value';
  END IF;
  FOR r IN
    SELECT c.conname, src.relname AS tbl, ref.relname AS reftbl, c.conrelid, c.confrelid,
           c.conkey, c.confkey, c.confdeltype
    FROM pg_constraint c
    JOIN pg_class src ON src.oid = c.conrelid
    JOIN pg_class ref ON ref.oid = c.confrelid
    WHERE c.contype = 'f' AND src.relnamespace = 'rag'::regnamespace
      AND ref.relnamespace = 'rag'::regnamespace
      AND src.relname = ANY (public.release_tables())
    ORDER BY c.conname
  LOOP
    SELECT string_agg(quote_ident(a.attname), ', ' ORDER BY k.n) INTO v_cols
    FROM unnest(r.conkey) WITH ORDINALITY AS k(attnum, n)
    JOIN pg_attribute a ON a.attrelid = r.conrelid AND a.attnum = k.attnum;
    SELECT string_agg(quote_ident(a.attname), ', ' ORDER BY k.n) INTO v_refcols
    FROM unnest(r.confkey) WITH ORDINALITY AS k(attnum, n)
    JOIN pg_attribute a ON a.attrelid = r.confrelid AND a.attnum = k.attnum;
    EXECUTE format('ALTER TABLE %I.%I ADD CONSTRAINT %I FOREIGN KEY (%s) REFERENCES %I.%I (%s)%s',
      p_schema, r.tbl, r.conname, v_cols, p_schema, r.reftbl, v_refcols,
      CASE r.confdeltype WHEN 'c' THEN ' ON DELETE CASCADE' ELSE '' END);
  END LOOP;

  EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I.embedder WHERE id = $1)', p_schema)
    INTO v_ok USING p_embedder;
  IF NOT v_ok THEN
    RAISE EXCEPTION 'unknown embedder %', p_embedder USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_m NOT BETWEEN 4 AND 64 OR p_ef_construction NOT BETWEEN 16 AND 512
     OR p_ef_construction < 2 * p_m THEN
    RAISE EXCEPTION 'hnsw parameters out of range' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF pg_size_bytes(current_setting('maintenance_work_mem')) > pg_size_bytes('256MB') THEN
    RAISE EXCEPTION 'maintenance_work_mem above 256MB' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  v_name := rag.embedding_index_name(p_embedder);
  EXECUTE format(
    'CREATE INDEX %I ON %I.chunk_embedding USING hnsw (embedding public.vector_cosine_ops) '
    'WITH (m = %s, ef_construction = %s) WHERE embedder_id = %L',
    v_name, p_schema, p_m, p_ef_construction, p_embedder);

  FOREACH t IN ARRAY public.release_tables() LOOP
    EXECUTE format('ANALYZE %I.%I', p_schema, t);
  END LOOP;

  EXECUTE format('REVOKE INSERT ON ALL TABLES IN SCHEMA %I FROM ops', p_schema);
  EXECUTE format('GRANT USAGE ON SCHEMA %I TO api_ro, ml_ro', p_schema);
  EXECUTE format('GRANT SELECT ON ALL TABLES IN SCHEMA %I TO api_ro, ml_ro', p_schema);
  RETURN v_name;
END
$fn$;

-- 3. Drop a release schema (abandoned import, prune of old releases) --------------------
-- Refuses the template, any name outside the pattern, a schema not owned by rag_owner,
-- and a schema that is on a runtime role's search_path (the active release).
CREATE FUNCTION public.release_drop_schema(p_schema text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF NOT public.release_schema_name_ok(p_schema) THEN
    RAISE EXCEPTION 'invalid release schema name' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = p_schema) THEN
    RETURN false;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_namespace
                 WHERE nspname = p_schema AND nspowner = 'rag_owner'::regrole) THEN
    RAISE EXCEPTION 'schema % is not owned by rag_owner', p_schema
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM pg_db_role_setting s, unnest(s.setconfig) AS c(setting)
    WHERE s.setrole IN ('api_ro'::regrole, 'ml_ro'::regrole)
      AND c.setting LIKE 'search_path=%'
      AND p_schema = ANY (string_to_array(
            replace(replace(substr(c.setting, 13), '"', ''), ' ', ''), ','))
  ) THEN
    RAISE EXCEPTION 'schema % is on a runtime role''s search_path (active); activate another release first',
      p_schema USING ERRCODE = 'object_in_use';
  END IF;
  EXECUTE format('DROP SCHEMA %I CASCADE', p_schema);
  RETURN true;
END
$fn$;

-- Grants (DB-1) --------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.release_check_importing(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.release_create_schema(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.release_finish_schema(text, text, int, int) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.release_drop_schema(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.release_create_schema(text) TO ops;
GRANT EXECUTE ON FUNCTION public.release_finish_schema(text, text, int, int) TO ops;
GRANT EXECUTE ON FUNCTION public.release_drop_schema(text) TO ops;

-- ops writes the log through these columns only (db_user, created_at, at are defaults it
-- cannot override); it never deletes from either table.
GRANT SELECT ON public.release, public.release_event TO ops;
GRANT INSERT (id, schema_name, manifest_sha256, bundle_sha256, subset, corpus_hash,
              imported_by, report) ON public.release TO ops;
GRANT UPDATE (status, ready_at, activated_at, deactivated_at, report) ON public.release TO ops;
GRANT USAGE, SELECT ON SEQUENCE public.release_id_seq TO ops;
GRANT INSERT (schema_name, event, actor, detail) ON public.release_event TO ops;
GRANT USAGE ON SEQUENCE public.release_event_id_seq TO ops;

-- The bundle records the migration version it was exported at; import refuses another.
GRANT SELECT ON public.schema_migrations TO ops;

-- migrate:down
REVOKE SELECT ON public.schema_migrations FROM ops;
DROP FUNCTION public.release_drop_schema(text);
DROP FUNCTION public.release_finish_schema(text, text, int, int);
DROP FUNCTION public.release_create_schema(text);
DROP FUNCTION public.release_check_importing(text);
DROP FUNCTION public.release_schema_name_ok(text);
DROP FUNCTION public.release_tables();
DROP TABLE public.release_event;
DROP TABLE public.release;
-- Release schemas themselves are left in place (they may be the active one).
