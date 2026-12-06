# api <-> ml-serve contract fixtures

Shared by `apps/ml/tests/unit/test_contract.py` (pytest) and
`apps/api/src/search/contract.spec.ts` (Jest). They live here because the ml test image
only copies `apps/ml`; the api tests read them from the checkout.

- `retrieve_request.json`: the body `api` sends to `POST /retrieve`.
- `retrieve_response.json`: a `POST /retrieve` 200 body for `fts`. `timingsMs.total` is
  measured, so the ml test compares it by key only.
- `retrieve_response_hybrid.json` (M3): the same shape for `hybrid`. Only `timingsMs`
  differs in its keys: `fts` -> `{fts, total}`, `dense` -> `{embed, dense, total}`,
  `hybrid` -> `{embed, fts, dense, fuse, total}`. `score` is the RRF score for hybrid and
  the cosine similarity for dense (different scales; only the order is comparable).
- `error_codes.json`: ml error codes `api` must recognise, with their HTTP status. M3 adds
  the 503 `not_ready` (query model still loading or failed, or no corpus can be served;
  `Retry-After: 5`): transient only (model loading, no ready corpus yet, vectors or index
  being built). A state only an operator can fix (the served corpus has no vector set for
  the live embedder, no HNSW index, or an index shared by two corpora) is the existing
  422 `config_unavailable`, without `Retry-After`; `/health` then reports
  `configs.<dense|hybrid>.state` = `no_vectors` | `no_index` | `shared_index` and status
  `degraded`.
- `runs_queries.sql` (M3): the read queries behind `/api/runs*`, run as `api_ro` by
  `tests/integration/test_runs_queries.py`.
- `normalization.json`: query normalization cases both implementations must agree on.

Renaming a field on one side without the other breaks a test on that side.
