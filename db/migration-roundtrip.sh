#!/usr/bin/env bash
# Migration round trip for the M2 index-name migrations, on a THROWAWAY compose project:
#   up (with indexes) -> rollback 20261206110000 and 20261206100000 -> up again,
# checking index names, embedding_set.index_params and the build function at each step,
# then that a rollback refuses when two embedders would collide under the old names.
#
#   COMPOSE="docker compose --env-file /dev/null -p rag-eval-lab-rt" \
#     POSTGRES_PASSWORD=... RAG_OWNER_PASSWORD=... OPS_PASSWORD=... \
#     API_RO_PASSWORD=... ML_RO_PASSWORD=... db/migration-roundtrip.sh
#
# Never point it at a database you care about: it creates test embedders and rolls the
# schema back and forth. Prints what it checks; exits non-zero on the first mismatch.
set -euo pipefail
: "${COMPOSE:?set COMPOSE to a docker compose command with a throwaway -p project}"

psql_ops() { $COMPOSE exec -T -e PGPASSWORD="$OPS_PASSWORD" db \
  psql -X -q -t -A -v ON_ERROR_STOP=1 -h 127.0.0.1 -U ops -d rag -c "$1"; }
migrate() { $COMPOSE run --rm --no-deps migrate "$@"; }
expect() { # label, actual, expected
  if [ "$2" != "$3" ]; then echo "FAIL $1: got [$2], expected [$3]"; exit 1; fi
  echo "ok   $1: $2"
}
md5name() { echo "chunk_embedding_hnsw_$(printf '%s' "$1" | md5sum | cut -c1-24)"; }

$COMPOSE up -d --wait db >/dev/null
migrate up >/dev/null

psql_ops "INSERT INTO corpus (name, adapter, source_url, license_spdx, attribution,
            dataset_revision, subset, corpus_hash, status)
          VALUES ('roundtrip', 'x', 'x', 'x', 'x', 'x', 'rt', 'roundtrip-hash', 'ready')
          ON CONFLICT DO NOTHING" >/dev/null
for id in rt.dot rt-dash; do
  psql_ops "INSERT INTO embedder (id, hf_repo, hf_revision, dims, query_prefix, doc_prefix,
              normalize, max_tokens, pooling, runtime, artifact, artifact_sha256)
            VALUES ('$id', 'test/rt', repeat('0', 40), 384, '', '', true, 512, 'none',
                    'synthetic', 'x', repeat('0', 64)) ON CONFLICT DO NOTHING" >/dev/null
  psql_ops "SELECT build_embedding_index('$id', 16, 64)" >/dev/null
  psql_ops "INSERT INTO embedding_set (corpus_id, embedder_id, preprocessing_version,
              index_params, status)
            SELECT id, '$id', 'rt', jsonb_build_object('index_name', 'stale'), 'ready'
            FROM corpus WHERE name = 'roundtrip'
            ON CONFLICT (corpus_id, embedder_id) DO NOTHING" >/dev/null
done
# index_params hold a stale name; re-applying 20261206110000 must fix it.
migrate rollback >/dev/null  # 20261206110000
migrate up >/dev/null

names() { psql_ops "SELECT string_agg(indexname, ',' ORDER BY indexname) FROM pg_indexes
                    WHERE schemaname = 'rag' AND indexdef LIKE '%''rt%'"; }
params() { psql_ops "SELECT string_agg(index_params->>'index_name', ',' ORDER BY embedder_id)
                     FROM embedding_set WHERE embedder_id IN ('rt.dot', 'rt-dash')"; }
up_names="$(printf '%s\n' "$(md5name rt.dot)" "$(md5name rt-dash)" | sort | paste -sd,)"
expect "up: index names" "$(names)" "$up_names"
expect "up: index_params" "$(params)" "$(md5name rt-dash),$(md5name rt.dot)"
expect "up: no parallel workers in the build function" \
  "$(psql_ops "SELECT array_to_string(proconfig, ' ') FROM pg_proc
               WHERE proname = 'build_embedding_index'" | grep -o 'max_parallel_maintenance_workers=0')" \
  "max_parallel_maintenance_workers=0"

migrate rollback >/dev/null  # 20261206110000
migrate rollback >/dev/null  # 20261206100000
expect "down: index names" "$(names)" "chunk_embedding_hnsw_rt_dash,chunk_embedding_hnsw_rt_dot"
expect "down: index_params" "$(params)" "chunk_embedding_hnsw_rt_dash,chunk_embedding_hnsw_rt_dot"
expect "down: build function without the 256MB check" \
  "$(psql_ops "SELECT position('256MB' IN prosrc) FROM pg_proc WHERE proname = 'build_embedding_index'")" "0"
psql_ops "SELECT drop_embedding_index('rt.dot')" >/dev/null
expect "down: drop finds the renamed index" \
  "$(psql_ops "SELECT count(*) FROM pg_indexes WHERE indexname = 'chunk_embedding_hnsw_rt_dot'")" "0"
psql_ops "SELECT build_embedding_index('rt.dot', 16, 64)" >/dev/null

migrate up >/dev/null
expect "up again: index names" "$(names)" "$up_names"
expect "up again: index_params" "$(params)" "$(md5name rt-dash),$(md5name rt.dot)"

# Collision: 'rt.twin' and 'rt-twin' have distinct md5 names but one old name.
for id in rt.twin rt-twin; do
  psql_ops "INSERT INTO embedder (id, hf_repo, hf_revision, dims, query_prefix, doc_prefix,
              normalize, max_tokens, pooling, runtime, artifact, artifact_sha256)
            VALUES ('$id', 'test/rt', repeat('0', 40), 384, '', '', true, 512, 'none',
                    'synthetic', 'x', repeat('0', 64)) ON CONFLICT DO NOTHING" >/dev/null
  psql_ops "SELECT build_embedding_index('$id', 16, 64)" >/dev/null
done
migrate rollback >/dev/null  # 20261206110000
log=$(mktemp)
if migrate rollback >"$log" 2>&1; then
  echo "FAIL collision: rollback of 20261206100000 succeeded"; exit 1
fi
expect "collision: rollback refused" \
  "$(grep -o 'cannot roll back: index name chunk_embedding_hnsw_rt_twin is needed by two embedders' "$log" | head -1)" \
  "cannot roll back: index name chunk_embedding_hnsw_rt_twin is needed by two embedders"
expect "collision: indexes untouched (transaction rolled back)" \
  "$(psql_ops "SELECT count(*) FROM pg_indexes WHERE indexname IN ('$(md5name rt.twin)', '$(md5name rt-twin)')")" "2"
migrate up >/dev/null
echo "round trip ok"
