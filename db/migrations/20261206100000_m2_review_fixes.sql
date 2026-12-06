-- migrate:up
-- M2 review fixes (runs as rag_owner):
-- 1. HNSW index names: translate('.-', '__') mapped two valid embedder ids ('a.b' and
--    'a-b') to one name, so building the second dropped the first's index. The name is
--    now derived from md5(id) (24 hex chars, 2^96 space). Existing indexes are renamed
--    to their embedder's new name, found from the index predicate.
-- 2. maintenance_work_mem is capped inside the SECURITY DEFINER build (256MB; the db
--    container has 768 MB). ops sets it per session, so the function checks it.
-- 3. Append-only tables for ops: embedder and eval_result are INSERT-only, eval_run
--    gets UPDATE on the four columns a run's lifecycle writes, and nothing is deleted
--    by ops directly. Corpus replacement still removes runs, embeddings and results
--    through ON DELETE CASCADE, which Postgres executes as the referencing table's
--    owner (rag_owner), not as ops.

CREATE OR REPLACE FUNCTION rag.embedding_index_name(p_embedder text)
RETURNS text
LANGUAGE sql IMMUTABLE STRICT
AS $fn$
  SELECT 'chunk_embedding_hnsw_' || left(md5(p_embedder), 24)
$fn$;

DO $do$
DECLARE
  r record;
  v_embedder text;
  v_new text;
BEGIN
  FOR r IN
    SELECT i.relname AS name, pg_get_expr(x.indpred, x.indrelid) AS pred
    FROM pg_index x
    JOIN pg_class i ON i.oid = x.indexrelid
    JOIN pg_class t ON t.oid = x.indrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'rag' AND t.relname = 'chunk_embedding'
      AND i.relname LIKE 'chunk\_embedding\_hnsw\_%'
  LOOP
    v_embedder := substring(r.pred FROM $re$embedder_id = '([^']+)'$re$);
    CONTINUE WHEN v_embedder IS NULL;
    v_new := rag.embedding_index_name(v_embedder);
    IF r.name <> v_new THEN
      EXECUTE format('ALTER INDEX rag.%I RENAME TO %I', r.name, v_new);
    END IF;
  END LOOP;
END
$do$;

CREATE OR REPLACE FUNCTION rag.build_embedding_index(p_embedder text, p_m int, p_ef_construction int)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = rag, public, pg_temp
AS $fn$
DECLARE
  v_name text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM rag.embedder WHERE id = p_embedder) THEN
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
  EXECUTE format('DROP INDEX IF EXISTS rag.%I', v_name);
  EXECUTE format(
    'CREATE INDEX %I ON rag.chunk_embedding USING hnsw (embedding vector_cosine_ops) '
    'WITH (m = %s, ef_construction = %s) WHERE embedder_id = %L',
    v_name, p_m, p_ef_construction, p_embedder);
  RETURN v_name;
END
$fn$;
-- (drop_embedding_index calls rag.embedding_index_name, so it follows the new names.)

REVOKE UPDATE, DELETE ON rag.embedder, rag.eval_result FROM ops;
REVOKE UPDATE, DELETE ON rag.eval_run FROM ops;
GRANT UPDATE (status, metrics, duration_ms, notes) ON rag.eval_run TO ops;

-- migrate:down
-- Reverse of the up section, in reverse order (fixed in the M2 re-review: the first
-- version only restored the name function and left md5-named indexes orphaned, so
-- build/drop after a rollback no longer found them).
GRANT UPDATE, DELETE ON rag.embedder, rag.eval_result, rag.eval_run TO ops;

-- The previous build function, without the 256MB maintenance_work_mem check.
CREATE OR REPLACE FUNCTION rag.build_embedding_index(p_embedder text, p_m int, p_ef_construction int)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = rag, public, pg_temp
AS $fn$
DECLARE
  v_name text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM rag.embedder WHERE id = p_embedder) THEN
    RAISE EXCEPTION 'unknown embedder %', p_embedder USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF p_m NOT BETWEEN 4 AND 64 OR p_ef_construction NOT BETWEEN 16 AND 512
     OR p_ef_construction < 2 * p_m THEN
    RAISE EXCEPTION 'hnsw parameters out of range' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  v_name := rag.embedding_index_name(p_embedder);
  EXECUTE format('DROP INDEX IF EXISTS rag.%I', v_name);
  EXECUTE format(
    'CREATE INDEX %I ON rag.chunk_embedding USING hnsw (embedding vector_cosine_ops) '
    'WITH (m = %s, ef_construction = %s) WHERE embedder_id = %L',
    v_name, p_m, p_ef_construction, p_embedder);
  RETURN v_name;
END
$fn$;

-- Rename every embedder index back to the translate() name. Two embedders that collide
-- under the old rule ('a.b' and 'a-b') cannot both keep an index: the rollback stops
-- with an error instead of silently dropping one.
DO $do$
DECLARE
  r record;
  v_embedder text;
  v_old text;
BEGIN
  FOR r IN
    SELECT i.relname AS name, pg_get_expr(x.indpred, x.indrelid) AS pred
    FROM pg_index x
    JOIN pg_class i ON i.oid = x.indexrelid
    JOIN pg_class t ON t.oid = x.indrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'rag' AND t.relname = 'chunk_embedding'
      AND i.relname LIKE 'chunk\_embedding\_hnsw\_%'
  LOOP
    v_embedder := substring(r.pred FROM $re$embedder_id = '([^']+)'$re$);
    CONTINUE WHEN v_embedder IS NULL;
    v_old := 'chunk_embedding_hnsw_' || translate(v_embedder, '.-', '__');
    CONTINUE WHEN r.name = v_old;
    IF to_regclass(format('rag.%I', v_old)) IS NOT NULL THEN
      RAISE EXCEPTION 'cannot roll back: index name % is needed by two embedders', v_old;
    END IF;
    EXECUTE format('ALTER INDEX rag.%I RENAME TO %I', r.name, v_old);
  END LOOP;
END
$do$;
UPDATE rag.embedding_set
SET index_params = jsonb_set(index_params, '{index_name}',
      to_jsonb('chunk_embedding_hnsw_' || translate(embedder_id, '.-', '__')))
WHERE index_params ? 'index_name';

CREATE OR REPLACE FUNCTION rag.embedding_index_name(p_embedder text)
RETURNS text
LANGUAGE sql IMMUTABLE STRICT
AS $fn$
  SELECT 'chunk_embedding_hnsw_' || translate(p_embedder, '.-', '__')
$fn$;
