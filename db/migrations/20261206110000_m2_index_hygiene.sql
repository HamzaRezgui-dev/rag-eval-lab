-- migrate:up
-- M2 re-review nits (runs as rag_owner). A new migration rather than an edit of
-- 20261206100000: applied migrations are frozen (lessons.md), only that file's `down`
-- section was fixed.
-- 1. The build runs without parallel maintenance workers whatever the caller's session
--    says (the server default is already 0 in compose; this makes it a property of the
--    function, like the 256MB maintenance_work_mem cap).
-- 2. embedding_set.index_params.index_name follows the index names of 20261206100000.
ALTER FUNCTION rag.build_embedding_index(text, int, int)
  SET max_parallel_maintenance_workers = 0;

UPDATE rag.embedding_set
SET index_params = jsonb_set(index_params, '{index_name}',
      to_jsonb(rag.embedding_index_name(embedder_id)))
WHERE index_params ? 'index_name';

-- migrate:down
ALTER FUNCTION rag.build_embedding_index(text, int, int)
  RESET max_parallel_maintenance_workers;
-- index_params names are left as they are: they match rag.embedding_index_name until
-- 20261206100000 is rolled back, whose down section renames both the indexes and these.
