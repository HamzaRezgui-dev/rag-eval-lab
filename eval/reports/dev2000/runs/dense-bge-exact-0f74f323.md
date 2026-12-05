# Retrieval run `dense:bge` on `dev2000`

- run id: `0f74f323-ec08-49cb-b34c-322d83d37847`
- config: `dense:bge` (dense, exact cosine scan (reference; CI uses exact search))
- config_hash: `9aa38c409375286a2d179c19711cc6266b6ab3f57208c8dfc96a939df19a09b9`
- search mode: `exact`
- depth: 100 (MRR@100); ranked lists stored to 20
- corpus: id 1, 19327 chunks, corpus_hash `8e714d25983f759a910ce21cb930f21031d3fd71a8f7366dd549e2747cb96e99`
- questions: 2000
- code_version: `47c064b7400f8f2aaac2c38a28c76cf7c58339c5`
- model_revisions: `{'dataset': {'hotpotqa': '1908d6afbbead072334abe2965f91bd2709910ab'}, 'bge-small-en-v1.5': {'hf_repo': 'BAAI/bge-small-en-v1.5', 'hf_revision': '5c38ec7c405ec4b44b94cc5a9bb96e735b38267a', 'artifact': 'onnx/model.onnx', 'artifact_sha256': '828e1496d7fabb79cfa4dcd84fa38625c0d3d21da474a00f08db0f559940cf35', 'runtime': 'onnx-fp32'}}`
- embeddings_hashes: `{'bge-small-en-v1.5': {'embeddings_hash': 'cfbc23234871d49e09c43f8ea4685abc36ea0ed887274d546957d6c60cba7669', 'question_embeddings_hash': '10b95220b6830ee3cfe7c3e2435066c3037948077939c3ec938864ed15f8b287'}}`
- host: `{'label': 'dev machine', 'cpu_model': 'AMD Ryzen 7 7700 8-Core Processor', 'logical_cpus': 16, 'avx2': True, 'avx512f': True, 'mem_total_mb': 7462, 'container_mem_limit_mb': 3072, 'threads': None, 'python': '3.12.16', 'kernel': '6.6.87.2-microsoft-standard-WSL2', 'postgres': '17.12 (Debian 17.12-1.pgdg12+1)', 'pgvector': '0.8.7'}`
- run_key: `6e5a32e0231af9cdfc211b2f74e41fe821aa3cb48503919f2c8b26166f33d6c3`
- duration: 98181 ms; per-query latency (this host) p50 30.849 ms, p95 36.493 ms
- ranx cross-check: `{'status': 'pass', 'tolerance': 1e-09, 'max_abs_diff': 0.0, 'n_values': 24000, 'n_questions': 2000, 'ranx_version': '0.3.21'}`

| metric | overall | bridge | comparison |
|---|---|---|---|
| n | 2000 | 1598 | 402 |
| recall@1 | 0.4417 | 0.4290 | 0.4925 |
| recall@2 | 0.6950 | 0.6333 | 0.9403 |
| recall@5 | 0.8100 | 0.7641 | 0.9925 |
| recall@10 | 0.8625 | 0.8282 | 0.9988 |
| recall@20 | 0.8982 | 0.8730 | 0.9988 |
| hit@1 | 0.8835 | 0.8579 | 0.9851 |
| hit@2 | 0.9430 | 0.9293 | 0.9975 |
| hit@5 | 0.9735 | 0.9668 | 1.0000 |
| hit@10 | 0.9875 | 0.9844 | 1.0000 |
| hit@20 | 0.9925 | 0.9906 | 1.0000 |
| both_hit@1 | 0.0000 | 0.0000 | 0.0000 |
| both_hit@2 | 0.4470 | 0.3373 | 0.8831 |
| both_hit@5 | 0.6465 | 0.5613 | 0.9851 |
| both_hit@10 | 0.7375 | 0.6721 | 0.9975 |
| both_hit@20 | 0.8040 | 0.7553 | 0.9975 |
| mrr | 0.9247 | 0.9078 | 0.9921 |
| ndcg@10 | 0.8232 | 0.7827 | 0.9841 |

Earlier runs with the same run_key (reproducibility):

- `2089e0d6-c99a-4d69-806d-5ad05b31d63e` (2026-12-05T20:03:41.306782+00:00): identical
