# api <-> ml-serve contract fixtures

Shared by `apps/ml/tests/unit/test_contract.py` (pytest) and
`apps/api/src/search/contract.spec.ts` (Jest). They live here because the ml test image
only copies `apps/ml`; the api tests read them from the checkout.

- `retrieve_request.json`: the body `api` sends to `POST /retrieve`.
- `retrieve_response.json`: a `POST /retrieve` 200 body. `timingsMs.total` is measured,
  so the ml test compares it by key only.
- `error_codes.json`: ml error codes `api` must recognise, with their HTTP status.
- `normalization.json`: query normalization cases both implementations must agree on.

Renaming a field on one side without the other breaks a test on that side.
