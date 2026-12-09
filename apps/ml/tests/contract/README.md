# api <-> ml-serve contract fixtures

Shared by `apps/ml/tests/unit/test_contract.py` (pytest) and
`apps/api/src/search/contract.spec.ts` (Jest). They live here because the ml test image
only copies `apps/ml`; the api tests read them from the checkout.

- `retrieve_request.json`: the body `api` sends to `POST /retrieve`. Fields: `query`,
  `config`, `k`, `questionId?` (and `rerankTopN?`, ignored: rerank is offline only).
  Unknown fields are refused with 422 `invalid_request`; `candidates` was removed in the
  M3 review (served = evaluated, ADR-037).
- `retrieve_response.json`: a `POST /retrieve` 200 body for `fts`. `timingsMs.total` is
  measured, so the ml test compares it by key only.
- `retrieve_response_hybrid.json` (M3): the same shape for `hybrid`. Only `timingsMs`
  differs in its keys: `fts` -> `{fts, total}`, `dense` -> `{embed, dense, total}`,
  `hybrid` -> `{embed, fts, dense, fuse, total}`. `score` is the RRF score for hybrid and
  the cosine similarity for dense (different scales; only the order is comparable).
- `error_codes.json`: ml error codes `api` must recognise, with their HTTP status. M3 adds
  the 503 `not_ready` (`Retry-After: 5`), for transient states only: query model still
  loading, no ready corpus yet, vectors or index being built. A state only an operator can
  fix (two or more ready corpora and no SERVE_SUBSET; the query model failed to load,
  which is never retried; the served corpus has no vector set for the live embedder, no
  HNSW index, or an index shared by two corpora) is the existing 422
  `config_unavailable`, without `Retry-After`. The full table (state, configs it blocks,
  permanent, status, code, Retry-After) is `answers` in `served_corpus_cases.json`.
  `/health` then reports `configs.<config>.state` = `corpus_ambiguous` | `model_failed` |
  `no_vectors` | `no_index` | `shared_index`, status `degraded`, and `problems` names the
  cause (`corpus_ambiguous` once; `dense_model_failed`, `dense_no_vectors`, ... per config).
- `runs_queries.sql` (M3): the read queries behind `/api/runs*`, run as `api_ro` by
  `tests/integration/test_runs_queries.py`.
- `normalization.json`: query normalization cases both implementations must agree on.
- `served_corpus_cases.json` (M3 test pass): how `SERVE_SUBSET` is parsed and how the
  ready corpora returned by the served-corpus SQL become one served id or `none` /
  `ambiguous` (ADR-036), and since the M3 review the `answers` table above. Checked by
  `tests/unit/test_served_corpus_contract.py` and
  `apps/api/src/db/served-corpus.spec.ts`; the SQL text is compared by the api test.

Renaming a field on one side without the other breaks a test on that side.
