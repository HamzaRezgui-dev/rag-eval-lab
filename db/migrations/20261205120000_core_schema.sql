-- migrate:up
-- Core corpus schema (plan.md section 7, M1 subset). Runs as rag_owner.
-- Dev and CI use one schema `rag`; production uses versioned rag_rN schemas (ADR-022).
-- Application SQL never qualifies these tables: the role's search_path selects the schema.

CREATE SCHEMA rag;

CREATE TABLE rag.corpus (
  id               serial PRIMARY KEY,
  name             text NOT NULL,
  adapter          text NOT NULL,
  source_url       text NOT NULL,
  license_spdx     text NOT NULL,
  attribution      text NOT NULL,
  dataset_revision text NOT NULL,
  subset           text NOT NULL,
  n_documents      int NOT NULL DEFAULT 0,
  n_chunks         int NOT NULL DEFAULT 0,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (name, subset)
);

CREATE TABLE rag.document (
  id           bigserial PRIMARY KEY,
  corpus_id    int NOT NULL REFERENCES rag.corpus (id) ON DELETE CASCADE,
  external_ref text NOT NULL,
  title        text NOT NULL,
  url          text NOT NULL,
  content_hash text NOT NULL,
  metadata     jsonb NOT NULL DEFAULT '{}'::jsonb,
  UNIQUE (corpus_id, external_ref)
);

CREATE TABLE rag.chunk (
  id                bigserial PRIMARY KEY,
  corpus_id         int NOT NULL REFERENCES rag.corpus (id) ON DELETE CASCADE,
  document_id       bigint NOT NULL REFERENCES rag.document (id) ON DELETE CASCADE,
  ordinal           int NOT NULL,
  title             text NOT NULL,
  text              text NOT NULL,
  sentences         jsonb NOT NULL,
  n_tokens_embedder int,
  tsv               tsvector GENERATED ALWAYS AS
                      (to_tsvector('english'::regconfig, title || ' ' || text)) STORED,
  UNIQUE (document_id, ordinal)
);
CREATE INDEX chunk_tsv_gin ON rag.chunk USING gin (tsv);
CREATE INDEX chunk_corpus_idx ON rag.chunk (corpus_id);

CREATE TABLE rag.question (
  id          bigserial PRIMARY KEY,
  corpus_id   int NOT NULL REFERENCES rag.corpus (id) ON DELETE CASCADE,
  external_id text NOT NULL,
  text        text NOT NULL,
  answer      text NOT NULL,
  qtype       text NOT NULL CHECK (qtype IN ('bridge', 'comparison')),
  level       text NOT NULL,
  subsets     text[] NOT NULL DEFAULT '{}',
  UNIQUE (corpus_id, external_id)
);
CREATE INDEX question_external_id_idx ON rag.question (external_id);

CREATE TABLE rag.question_gold (
  question_id         bigint NOT NULL REFERENCES rag.question (id) ON DELETE CASCADE,
  chunk_id            bigint NOT NULL REFERENCES rag.chunk (id) ON DELETE CASCADE,
  supporting_sent_ids int[] NOT NULL,
  PRIMARY KEY (question_id, chunk_id)
);
CREATE INDEX question_gold_chunk_idx ON rag.question_gold (chunk_id);

-- Lexical OR query (system-design 10.1 item 2, threat model SQL-1 / DOS-5).
-- Built inside SQL from lexemes Postgres itself produced; the question is the only input
-- and is never concatenated into query syntax by application code. Each lexeme is quoted
-- with tsquery's own rules (quotes and backslashes doubled) and the first `max_lexemes`
-- distinct lexemes in question order are OR-ed. No lexemes (only stopwords, empty input)
-- gives NULL, which matches nothing and raises no notice.
CREATE FUNCTION rag.or_tsquery(question text, max_lexemes int DEFAULT 32)
RETURNS tsquery
LANGUAGE sql STABLE PARALLEL SAFE STRICT
AS $fn$
  SELECT string_agg(
           '''' || replace(replace(s.lexeme, '\', '\\'), '''', '''''') || '''',
           ' | ' ORDER BY s.first_pos
         )::tsquery
  FROM (
    SELECT lexeme, positions[1] AS first_pos
    FROM unnest(to_tsvector('english'::regconfig, question))
    ORDER BY positions[1]
    LIMIT greatest(least(max_lexemes, 64), 1)
  ) s
$fn$;

-- Grants (DB-1). Read-only runtime roles; ops loads data.
GRANT USAGE ON SCHEMA rag TO api_ro, ml_ro, ops;
GRANT SELECT ON ALL TABLES IN SCHEMA rag TO api_ro, ml_ro;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA rag TO ops;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA rag TO ops;
REVOKE ALL ON FUNCTION rag.or_tsquery(text, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION rag.or_tsquery(text, int) TO api_ro, ml_ro, ops;

-- migrate:down
DROP SCHEMA rag CASCADE;
