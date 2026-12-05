#!/bin/sh
# First-boot init, run once by the postgres image as the superuser (DB-1, DB-3).
# Creates the extension and the least-privilege roles. Table grants live in the
# dbmate migrations (run by rag_owner), so they are versioned with the schema.
#
# Roles:
#   rag_owner  owns the database (and so the public schema) and every table; used by
#              the `migrate` one-shot only. Not a superuser.
#   ops        loads corpus data (ingest, later bundle import); used by the `ops` one-shot.
#   api_ro     SELECT on corpus tables, INSERT/DELETE on public.request_timing.
#   ml_ro      SELECT on corpus tables.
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
SQL
