#!/bin/sh
# First-boot init, run once by the postgres image as the superuser (DB-1, DB-3).
# Removes the superuser's password, creates the extension and the least-privilege roles.
# Table grants live in the dbmate migrations (run by rag_owner), so they are versioned
# with the schema.
#
# Roles:
#   rag_owner  owns the database (and so the public schema) and every table; used by
#              the `migrate` one-shot only. Not a superuser.
#   ops        loads corpus data (ingest, later bundle import); used by the `ops` one-shot.
#   api_ro     SELECT on corpus tables, INSERT/DELETE on public.request_timing.
#   ml_ro      SELECT on corpus tables.
#   rag_release NOLOGIN. Owns public.release_set_search_path() and nothing else: the one
#              place that switches api_ro/ml_ro to a release schema (ADR-022, ADR-051).
#              ALTER ROLE ... SET for another role needs CREATEROLE plus ADMIN on that
#              role (PG16+), which no login role should hold, so it lives here, created
#              once at first boot by the superuser. Databases initialized before
#              2026-12-22 do not have it (import works there, activation does not).
set -eu

for v in RAG_OWNER_PASSWORD OPS_PASSWORD API_RO_PASSWORD ML_RO_PASSWORD; do
  eval "val=\${$v:-}"
  if [ -z "$val" ]; then
    echo "10-roles.sh: $v is not set" >&2
    exit 1
  fi
done

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  -v db="$POSTGRES_DB" \
  -v owner_pw="$RAG_OWNER_PASSWORD" -v ops_pw="$OPS_PASSWORD" \
  -v api_pw="$API_RO_PASSWORD" -v ml_pw="$ML_RO_PASSWORD" <<'SQL'
-- No network login for the superuser (security audit M-1). POSTGRES_PASSWORD is only what
-- the image needs to run initdb; without a stored password, scram refuses every TCP
-- login from another container, whatever password it sends. Admin access stays on the
-- local socket (`docker exec`, "trust" in the image's pg_hba.conf), which is also what
-- the image uses for the rest of this init. CURRENT_USER is $POSTGRES_USER here.
-- First statement on purpose: if a later one fails, the image does not rerun init on the
-- half-initialized volume, and the superuser must not be left with a password.
ALTER ROLE CURRENT_USER PASSWORD NULL;

CREATE EXTENSION IF NOT EXISTS vector;

CREATE ROLE rag_owner LOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB CONNECTION LIMIT 3
  PASSWORD :'owner_pw';
CREATE ROLE ops LOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB CONNECTION LIMIT 2
  PASSWORD :'ops_pw';
CREATE ROLE api_ro LOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB CONNECTION LIMIT 6
  PASSWORD :'api_pw';
CREATE ROLE ml_ro LOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB CONNECTION LIMIT 5
  PASSWORD :'ml_pw';

-- The database owner owns the public schema (PG15+: pg_database_owner), which is where
-- dbmate keeps schema_migrations and where request_timing lives.
ALTER DATABASE :"db" OWNER TO rag_owner;
REVOKE ALL ON DATABASE :"db" FROM PUBLIC;
GRANT CONNECT ON DATABASE :"db" TO rag_owner, ops, api_ro, ml_ro;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;

-- Runtime roles: bounded statements, dev/CI schema `rag` first on the path.
-- (Production switches releases by changing search_path to rag_rN, ADR-022.)
ALTER ROLE api_ro SET statement_timeout = '2s';
ALTER ROLE api_ro SET idle_in_transaction_session_timeout = '10s';
ALTER ROLE api_ro SET search_path = rag, public;
ALTER ROLE ml_ro SET statement_timeout = '2s';
ALTER ROLE ml_ro SET idle_in_transaction_session_timeout = '10s';
ALTER ROLE ml_ro SET search_path = rag, public;
ALTER ROLE ops SET search_path = rag, public;
ALTER ROLE ops SET idle_in_transaction_session_timeout = '60s';

-- Release activation (ADR-022, ADR-051; threat model SQL-2, DB-4). ops calls it inside
-- the activation transaction of `ml bundle activate|rollback|import`. It accepts `rag`
-- (dev/CI, or the empty template in production) or a release schema name; the schema
-- must exist, belong to rag_owner (created by public.release_create_schema) and already
-- be readable by both runtime roles (granted only by public.release_finish_schema, at
-- the end of an import). The name is checked against a fixed pattern and quoted with %I.
CREATE ROLE rag_release NOLOGIN NOSUPERUSER CREATEROLE NOCREATEDB NOINHERIT;
GRANT api_ro, ml_ro TO rag_release WITH ADMIN TRUE, INHERIT FALSE, SET FALSE;
CREATE FUNCTION public.release_set_search_path(p_schema text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF p_schema IS NULL OR p_schema !~ '^(rag|rag_r[1-9][0-9]{0,8})$' THEN
    RAISE EXCEPTION 'invalid schema name for a release' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_namespace
                 WHERE nspname = p_schema AND nspowner = 'rag_owner'::regrole) THEN
    RAISE EXCEPTION 'schema % does not exist or does not belong to rag_owner', p_schema
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF NOT (has_schema_privilege('api_ro', p_schema, 'USAGE')
          AND has_schema_privilege('ml_ro', p_schema, 'USAGE')) THEN
    RAISE EXCEPTION 'schema % is not readable by the runtime roles (import not finished)', p_schema
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  EXECUTE format('ALTER ROLE api_ro SET search_path = %I, public', p_schema);
  EXECUTE format('ALTER ROLE ml_ro SET search_path = %I, public', p_schema);
END
$fn$;
ALTER FUNCTION public.release_set_search_path(text) OWNER TO rag_release;
REVOKE ALL ON FUNCTION public.release_set_search_path(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.release_set_search_path(text) TO ops;
SQL
