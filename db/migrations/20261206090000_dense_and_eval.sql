-- migrate:up
-- M2: dense retrieval, versioning fields and eval runs (plan.md section 7,
-- system-design 5.2, ADR-006, ADR-022, ADR-033). Runs as rag_owner.

-- Versioning of the corpus ------------------------------------------------------------
-- corpus_hash: sha256 over the documents, the questions with their gold labels, the
-- adapter name and version, the dataset revision and the subset. Same hash + ready
-- means a re-ingest is a no-op.
ALTER TABLE rag.corpus
  ADD COLUMN corpus_hash text UNIQUE,
  ADD COLUMN status text NOT NULL DEFAULT 'ready' CHECK (status IN ('loading', 'ready'));

-- uid: stable content key, comparable across databases and releases (serial ids are
-- not). Same formula as rag_eval_ml.ingest.chunk_uid:
-- sha256(title || 0x1f || content_hash || 0x1f || ordinal).
ALTER TABLE rag.chunk
  ADD COLUMN uid text,
  ADD COLUMN n_tokens_gen int;
UPDATE rag.chunk c
SET uid = encode(sha256(convert_to(d.title || chr(31) || d.content_hash || chr(31) || c.ordinal::text, 'UTF8')), 'hex')
FROM rag.document d
WHERE d.id = c.document_id;
ALTER TABLE rag.chunk
  ALTER COLUMN uid SET NOT NULL,
  ADD CONSTRAINT chunk_corpus_uid_key UNIQUE (corpus_id, uid);
COMMENT ON COLUMN rag.chunk.n_tokens_embedder IS
  'tokens of the embedded document text with the bge tokenizer (special tokens included)';
COMMENT ON COLUMN rag.chunk.n_tokens_gen IS
  'tokens of the embedded document text with the generator tokenizer (granite-4.0-micro), no special tokens';

-- Embedder registry (plan.md section 7) ----------------------------------------------
-- One row per embedder id, written from rag_eval_ml.embedders.registry and never changed:
-- a new revision or runtime is a new id. `synthetic` is for integration tests only.
CREATE TABLE rag.embedder (
  id              text PRIMARY KEY CHECK (id ~ '^[a-z0-9][a-z0-9.-]{0,40}$'),
  hf_repo         text NOT NULL,
  hf_revision     text NOT NULL CHECK (hf_revision ~ '^[0-9a-f]{40}$'),
  dims            int NOT NULL CHECK (dims = 384),
  query_prefix    text NOT NULL,
  doc_prefix      text NOT NULL,
  normalize       boolean NOT NULL,
  max_tokens      int NOT NULL CHECK (max_tokens > 0),
  pooling         text NOT NULL,
  runtime         text NOT NULL CHECK (runtime IN ('onnx-fp32', 'torch-fp32', 'synthetic')),
  artifact        text NOT NULL,
  artifact_sha256 text NOT NULL CHECK (artifact_sha256 ~ '^[0-9a-f]{64}$'),
  created_at      timestamptz NOT NULL DEFAULT now()
);

-- One set of vectors per (corpus, embedder). embeddings_hash = sha256 over the sorted
-- (chunk uid, float32 vector bytes) pairs, read back from the database.
CREATE TABLE rag.embedding_set (
  id                       serial PRIMARY KEY,
  corpus_id                int NOT NULL REFERENCES rag.corpus (id) ON DELETE CASCADE,
  embedder_id              text NOT NULL REFERENCES rag.embedder (id),
  preprocessing_version    text NOT NULL,
  n_vectors                int NOT NULL DEFAULT 0,
  n_question_vectors       int NOT NULL DEFAULT 0,
  embeddings_hash          text,
  question_embeddings_hash text,
  index_params             jsonb NOT NULL DEFAULT '{}'::jsonb,
  embed_info               jsonb NOT NULL DEFAULT '{}'::jsonb,
  status                   text NOT NULL DEFAULT 'embedding'
                             CHECK (status IN ('embedding', 'indexing', 'ready')),
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now(),
  UNIQUE (corpus_id, embedder_id)
);

CREATE TABLE rag.chunk_embedding (
  chunk_id    bigint NOT NULL REFERENCES rag.chunk (id) ON DELETE CASCADE,
  embedder_id text NOT NULL REFERENCES rag.embedder (id),
  embedding   vector(384) NOT NULL,
  PRIMARY KEY (chunk_id, embedder_id)
);

-- Query vectors of the eval questions: runs can be replayed with SQL alone, and the
-- post-import ANN parity check (ADR-022) needs no model.
CREATE TABLE rag.question_embedding (
  question_id bigint NOT NULL REFERENCES rag.question (id) ON DELETE CASCADE,
  embedder_id text NOT NULL REFERENCES rag.embedder (id),
  embedding   vector(384) NOT NULL,
  PRIMARY KEY (question_id, embedder_id)
);

-- Eval runs (plan.md section 7, system-design 5.2) -----------------------------------
-- Append-only: running -> complete | failed. run_key = sha256(corpus_hash, embeddings
-- hashes, config_hash, code_version, search_mode); not unique on purpose, repeated runs
-- with the same key are the reproducibility check.
CREATE TABLE rag.eval_run (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at        timestamptz NOT NULL DEFAULT now(),
  kind              text NOT NULL CHECK (kind IN ('retrieval', 'generation')),
  config_name       text NOT NULL,
  config            jsonb NOT NULL,
  config_hash       text NOT NULL,
  corpus_id         int NOT NULL REFERENCES rag.corpus (id) ON DELETE CASCADE,
  corpus_hash       text NOT NULL,
  corpus_size       int NOT NULL,
  subset            text NOT NULL,
  n_questions       int NOT NULL,
  code_version      text NOT NULL,
  model_revisions   jsonb NOT NULL DEFAULT '{}'::jsonb,
  host              jsonb NOT NULL DEFAULT '{}'::jsonb,
  embedding_set_ids int[] NOT NULL DEFAULT '{}',
  embeddings_hashes jsonb NOT NULL DEFAULT '{}'::jsonb,
  search_mode       text NOT NULL CHECK (search_mode IN ('fts', 'exact', 'hnsw')),
  run_key           text NOT NULL,
  live_available    boolean NOT NULL,
  metrics           jsonb NOT NULL DEFAULT '{}'::jsonb,
  status            text NOT NULL DEFAULT 'running'
                      CHECK (status IN ('running', 'complete', 'failed')),
  duration_ms       bigint,
  notes             text
);
CREATE INDEX eval_run_created_at_idx ON rag.eval_run (created_at);
CREATE INDEX eval_run_run_key_idx ON rag.eval_run (run_key);

-- Ranked lists are kept to depth 20; gold_ranks covers the whole retrieval depth (100),
-- in gold chunk id order, NULL when a gold paragraph is not within the depth.
CREATE TABLE rag.eval_result (
  run_id           uuid NOT NULL REFERENCES rag.eval_run (id) ON DELETE CASCADE,
  question_id      bigint NOT NULL REFERENCES rag.question (id) ON DELETE CASCADE,
  ranked_chunk_ids bigint[] NOT NULL,
  scores           real[] NOT NULL,
  gold_chunk_ids   bigint[] NOT NULL,
  gold_ranks       int[] NOT NULL,
  metrics          jsonb NOT NULL,
  answer           text,
  citations        int[],
  em               real,
  f1               real,
  hhem             real,
  timings          jsonb NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (run_id, question_id)
);

-- Partial HNSW index per embedder (ADR-006), built by `ops` after the bulk load ------
-- `ops` has no DDL rights (DB-1). These two SECURITY DEFINER functions, owned by
-- rag_owner, are the only DDL it can trigger: they accept an embedder id that must
-- already be registered (and match the id pattern), quote it with format(%I / %L),
-- and bound the build parameters (ADR-033, threat model SQL-2).
CREATE FUNCTION rag.embedding_index_name(p_embedder text)
RETURNS text
LANGUAGE sql IMMUTABLE STRICT
AS $fn$
  SELECT 'chunk_embedding_hnsw_' || translate(p_embedder, '.-', '__')
$fn$;

CREATE FUNCTION rag.build_embedding_index(p_embedder text, p_m int, p_ef_construction int)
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

CREATE FUNCTION rag.drop_embedding_index(p_embedder text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = rag, public, pg_temp
AS $fn$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM rag.embedder WHERE id = p_embedder) THEN
    RAISE EXCEPTION 'unknown embedder %', p_embedder USING ERRCODE = 'invalid_parameter_value';
  END IF;
  EXECUTE format('DROP INDEX IF EXISTS rag.%I', rag.embedding_index_name(p_embedder));
END
$fn$;

-- Grants (DB-1) ---------------------------------------------------------------------
GRANT SELECT ON rag.embedder, rag.embedding_set, rag.chunk_embedding, rag.question_embedding,
  rag.eval_run, rag.eval_result TO api_ro, ml_ro;
GRANT SELECT, INSERT, UPDATE, DELETE ON rag.embedder, rag.embedding_set, rag.chunk_embedding,
  rag.question_embedding, rag.eval_run, rag.eval_result TO ops;
GRANT USAGE, SELECT ON SEQUENCE rag.embedding_set_id_seq TO ops;
REVOKE ALL ON FUNCTION rag.build_embedding_index(text, int, int) FROM PUBLIC;
REVOKE ALL ON FUNCTION rag.drop_embedding_index(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION rag.build_embedding_index(text, int, int) TO ops;
GRANT EXECUTE ON FUNCTION rag.drop_embedding_index(text) TO ops;

-- migrate:down
DROP FUNCTION rag.drop_embedding_index(text);
DROP FUNCTION rag.build_embedding_index(text, int, int);
DROP FUNCTION rag.embedding_index_name(text);
DROP TABLE rag.eval_result;
DROP TABLE rag.eval_run;
DROP TABLE rag.question_embedding;
DROP TABLE rag.chunk_embedding;
DROP TABLE rag.embedding_set;
DROP TABLE rag.embedder;
ALTER TABLE rag.chunk DROP CONSTRAINT chunk_corpus_uid_key, DROP COLUMN uid, DROP COLUMN n_tokens_gen;
ALTER TABLE rag.corpus DROP COLUMN status, DROP COLUMN corpus_hash;
