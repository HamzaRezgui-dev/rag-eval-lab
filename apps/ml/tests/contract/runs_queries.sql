-- Read queries behind /api/runs, /api/runs/:id, /api/runs/compare and
-- /api/runs/:id/results (plan.md section 8, M3 dashboard). Shared with the api the same
-- way as the JSON fixtures: tests/integration/test_runs_queries.py runs every query below
-- as `api_ro` against real eval runs, so a schema change that breaks one fails there.
--
-- Placeholders are node-postgres style ($1, $2, ...). Every query reads tables in the
-- role's search_path (schema `rag` in dev/CI, the active `rag_rN` release in production,
-- ADR-022); none is schema-qualified. api_ro has SELECT on all of them and nothing else.
-- Bounds (threat model DOS-7) are the api's job: limit <= 50, offset bounded, ids are
-- UUIDs, k in 1..20, enums validated. statement_timeout for api_ro is 2 s.
--
-- Shapes:
-- - eval_run.metrics: {"overall"|"bridge"|"comparison": {"n", "recall@k", "hit@k",
--   "both_hit@k" (k >= 2), "mrr", "ndcg@10"}, "latency_ms": {p50, p95, mean, host_label},
--   "depth", "ranx_check": {...}, "n_questions_without_gold"} with k in {1, 2, 5, 10, 20}.
-- - eval_run.config: the config as validated, description included, e.g.
--   {"name", "retriever": fts|dense|hybrid, "embedder", "search_mode", "ef_search",
--   "depth", "ks", "store_top", "max_lexemes", "rrf_k", "candidates",
--   "rerank": {"model", "top_n"}, "description"} (hybrid fields only on hybrid configs).
-- - eval_run.live_available: false for configs evaluated offline only (hybrid_rerank,
--   dense:granite); the UI greys them out (ADR-027).
-- - eval_result: ranked_chunk_ids/scores to depth 20 (store_top); gold_chunk_ids in id
--   order with gold_ranks aligned to them (1-based rank within depth 100, NULL beyond).
--   timings: {"retrieval_ms", and for hybrid "fts_ms", "dense_ms", "fuse_ms",
--   "rerank_ms"} measured on the run's host (eval_run.host.label).

-- name: list_runs
-- All complete runs, newest first. $1 kind (text|NULL), $2 subset (text|NULL),
-- $3 limit, $4 offset.
SELECT r.id, r.kind, r.config_name, r.config, r.config_hash, r.search_mode, r.subset,
       r.corpus_size, r.corpus_hash, r.n_questions, r.live_available, r.metrics,
       r.code_version, r.host, r.created_at, r.duration_ms
FROM eval_run r
WHERE r.status = 'complete'
  AND ($1::text IS NULL OR r.kind = $1::text)
  AND ($2::text IS NULL OR r.subset = $2::text)
ORDER BY r.created_at DESC, r.id
LIMIT $3::int OFFSET $4::int;

-- name: count_runs
-- Total for list_runs' pagination. $1 kind, $2 subset.
SELECT count(*)::int AS total
FROM eval_run r
WHERE r.status = 'complete'
  AND ($1::text IS NULL OR r.kind = $1::text)
  AND ($2::text IS NULL OR r.subset = $2::text);

-- name: latest_runs
-- The newest complete run per (subset, config name, search mode, config hash): the
-- dashboard's main table without the reproducibility repeats. $1 subset (text|NULL).
SELECT DISTINCT ON (r.subset, r.config_name, r.search_mode, r.config_hash)
       r.id, r.kind, r.config_name, r.config, r.config_hash, r.search_mode, r.subset,
       r.corpus_size, r.n_questions, r.live_available, r.metrics, r.code_version,
       r.host, r.created_at
FROM eval_run r
WHERE r.status = 'complete' AND r.kind = 'retrieval'
  AND ($1::text IS NULL OR r.subset = $1::text)
ORDER BY r.subset, r.config_name, r.search_mode, r.config_hash, r.created_at DESC;

-- name: get_run
-- One complete run with everything the detail page shows. $1 run id (uuid).
SELECT r.id, r.kind, r.config_name, r.config, r.config_hash, r.search_mode, r.subset,
       r.corpus_size, r.corpus_hash, r.n_questions, r.live_available, r.metrics,
       r.code_version, r.model_revisions, r.host, r.embeddings_hashes, r.run_key,
       r.created_at, r.duration_ms
FROM eval_run r
WHERE r.id = $1::uuid AND r.status = 'complete';

-- name: compare_runs
-- Metric deltas (b - a) per question type for two complete runs. $1 run a, $2 run b.
-- Rows: grp in overall|bridge|comparison, metric (incl. "n"), a, b, delta. Empty if
-- either run is missing. same_corpus tells the UI whether the numbers are comparable
-- (metrics depend on the corpus, plan.md section 6).
WITH a AS (SELECT metrics, corpus_hash FROM eval_run WHERE id = $1::uuid AND status = 'complete'),
     b AS (SELECT metrics, corpus_hash FROM eval_run WHERE id = $2::uuid AND status = 'complete')
SELECT g.grp, m.key AS metric,
       (a.metrics -> g.grp ->> m.key)::float8 AS a,
       (b.metrics -> g.grp ->> m.key)::float8 AS b,
       (b.metrics -> g.grp ->> m.key)::float8 - (a.metrics -> g.grp ->> m.key)::float8 AS delta,
       a.corpus_hash = b.corpus_hash AS same_corpus
FROM a, b,
     unnest(ARRAY['overall', 'bridge', 'comparison']) WITH ORDINALITY AS g(grp, ord),
     jsonb_each(a.metrics -> g.grp) AS m
WHERE m.key ~ '^((recall|hit|both_hit|ndcg)@[0-9]+|mrr|n)$'
  AND b.metrics -> g.grp ? m.key
ORDER BY g.ord, m.key;

-- name: run_results
-- Failure explorer: per-question results of one run with gold and retrieved titles.
-- $1 run id, $2 qtype (bridge|comparison|NULL), $3 missed (one|both|NULL),
-- $4 k (the cutoff that defines "missed", 1..20), $5 limit, $6 offset.
-- missed = both: no gold paragraph in the top k; one: some but not all gold in the top k.
-- A question without gold paragraphs is never "missed" (nothing to find).
-- n_found: gold paragraphs within the top k. Ordered by question id (stable pages).
SELECT q.external_id AS question_id, q.text AS question, q.qtype, q.answer,
       er.gold_chunk_ids, er.gold_ranks,
       (SELECT array_agg(c.title ORDER BY g.ord)
        FROM unnest(er.gold_chunk_ids) WITH ORDINALITY AS g(id, ord)
        JOIN chunk c ON c.id = g.id) AS gold_titles,
       er.ranked_chunk_ids, er.scores,
       (SELECT array_agg(c.title ORDER BY x.ord)
        FROM unnest(er.ranked_chunk_ids) WITH ORDINALITY AS x(id, ord)
        JOIN chunk c ON c.id = x.id) AS ranked_titles,
       er.metrics, er.timings, f.n_found
FROM eval_result er
JOIN question q ON q.id = er.question_id
CROSS JOIN LATERAL (
  SELECT count(*) FILTER (WHERE r <= $4::int)::int AS n_found FROM unnest(er.gold_ranks) AS r
) f
WHERE er.run_id = $1::uuid
  AND ($2::text IS NULL OR q.qtype = $2::text)
  AND ($3::text IS NULL
       OR ($3::text = 'both' AND f.n_found = 0 AND cardinality(er.gold_ranks) > 0)
       OR ($3::text = 'one' AND f.n_found > 0 AND f.n_found < cardinality(er.gold_ranks)))
ORDER BY q.id
LIMIT $5::int OFFSET $6::int;

-- name: count_run_results
-- Total for run_results' pagination, same filters. $1 run id, $2 qtype, $3 missed, $4 k.
SELECT count(*)::int AS total
FROM eval_result er
JOIN question q ON q.id = er.question_id
CROSS JOIN LATERAL (
  SELECT count(*) FILTER (WHERE r <= $4::int)::int AS n_found FROM unnest(er.gold_ranks) AS r
) f
WHERE er.run_id = $1::uuid
  AND ($2::text IS NULL OR q.qtype = $2::text)
  AND ($3::text IS NULL
       OR ($3::text = 'both' AND f.n_found = 0 AND cardinality(er.gold_ranks) > 0)
       OR ($3::text = 'one' AND f.n_found > 0 AND f.n_found < cardinality(er.gold_ranks)));

-- name: missed_summary
-- Header of the failure explorer: per question type, how many questions found both,
-- one or none of their gold paragraphs in the top k. $1 run id, $2 k. A question without
-- gold (possible only in the ci fixture tests) is in n but in none of the three counts.
SELECT q.qtype,
       count(*)::int AS n,
       count(*) FILTER (WHERE f.n_found = cardinality(er.gold_ranks)
                          AND cardinality(er.gold_ranks) > 0)::int AS found_all,
       count(*) FILTER (WHERE f.n_found > 0 AND f.n_found < cardinality(er.gold_ranks))::int
         AS missed_one,
       count(*) FILTER (WHERE f.n_found = 0 AND cardinality(er.gold_ranks) > 0)::int
         AS missed_both
FROM eval_result er
JOIN question q ON q.id = er.question_id
CROSS JOIN LATERAL (
  SELECT count(*) FILTER (WHERE r <= $2::int)::int AS n_found FROM unnest(er.gold_ranks) AS r
) f
WHERE er.run_id = $1::uuid
GROUP BY q.qtype
ORDER BY q.qtype;
