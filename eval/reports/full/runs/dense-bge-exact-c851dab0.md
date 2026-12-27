# Retrieval run `dense:bge` (exact) on `full`

- run id: `c851dab0-f471-4c30-b5bc-6dc76b14d3df`
- config: `dense:bge` (dense, exact cosine scan (reference; CI uses exact search))
- config_hash: `9aa38c409375286a2d179c19711cc6266b6ab3f57208c8dfc96a939df19a09b9`
- search mode: `exact`
- depth: 100 (MRR@100); ranked lists stored to 20
- corpus: id 3, 66581 chunks, corpus_hash `0946c867590bb43611446eb292f3de1c3ca55fb0c6c14d52f9c9e6628ffe9123`
- questions: 7405
- code_version: `01fc093c94b01a610095fd7de65a9cada7740229`
- model_revisions: `{'dataset': {'hotpotqa': '1908d6afbbead072334abe2965f91bd2709910ab'}, 'bge-small-en-v1.5': {'hf_repo': 'BAAI/bge-small-en-v1.5', 'hf_revision': '5c38ec7c405ec4b44b94cc5a9bb96e735b38267a', 'artifact': 'onnx/model.onnx', 'artifact_sha256': '828e1496d7fabb79cfa4dcd84fa38625c0d3d21da474a00f08db0f559940cf35', 'runtime': 'onnx-fp32'}}`
- embeddings_hashes: `{'bge-small-en-v1.5': {'embeddings_hash': 'c962640dc7276b181246f4a4ec59a83febdd2f423b281c5cf45a678d944f57bd', 'question_embeddings_hash': '146f2cd5330e07b3e6cf055bdc9af84b86e4af6815b24668cf0f4d3e966ec367'}}`
- host: `{'label': 'dev machine', 'cpu_model': 'AMD Ryzen 7 7700 8-Core Processor', 'logical_cpus': 16, 'avx2': True, 'avx512f': True, 'mem_total_mb': 7462, 'container_mem_limit_mb': 3072, 'threads': None, 'python': '3.12.16', 'kernel': '6.6.87.2-microsoft-standard-WSL2', 'postgres': '17.12 (Debian 17.12-1.pgdg12+1)', 'pgvector': '0.8.7'}`
- run_key: `43974407e5caaba16e5a9adb1df0dcf0a80e8d3cad56f9f14f3a5412da515295`
- duration: 742097 ms; per-query latency (this host) p50 99.149 ms, p95 114.614 ms
- ranx cross-check: `{'status': 'pass', 'tolerance': 1e-09, 'max_abs_diff': 0.0, 'n_values': 88860, 'n_questions': 7405, 'ranx_version': '0.3.21'}`

| metric | overall | bridge | comparison |
|---|---|---|---|
| n | 7405 | 5918 | 1487 |
| recall@1 | 0.4324 | 0.4180 | 0.4899 |
| recall@2 | 0.6589 | 0.5945 | 0.9149 |
| recall@5 | 0.7751 | 0.7219 | 0.9866 |
| recall@10 | 0.8269 | 0.7845 | 0.9956 |
| recall@20 | 0.8636 | 0.8301 | 0.9970 |
| hit@1 | 0.8648 | 0.8359 | 0.9798 |
| hit@2 | 0.9273 | 0.9099 | 0.9966 |
| hit@5 | 0.9643 | 0.9554 | 1.0000 |
| hit@10 | 0.9774 | 0.9718 | 1.0000 |
| hit@20 | 0.9864 | 0.9829 | 1.0000 |
| both_hit@2 | 0.3904 | 0.2791 | 0.8332 |
| both_hit@5 | 0.5858 | 0.4885 | 0.9731 |
| both_hit@10 | 0.6763 | 0.5972 | 0.9913 |
| both_hit@20 | 0.7409 | 0.6773 | 0.9939 |
| mrr | 0.9094 | 0.8894 | 0.9892 |
| ndcg@10 | 0.7917 | 0.7456 | 0.9755 |
