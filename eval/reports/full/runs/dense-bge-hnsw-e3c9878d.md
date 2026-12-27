# Retrieval run `dense:bge` (hnsw, ef=200) on `full`

- run id: `e3c9878d-da17-4e96-a467-e999b5c141bd`
- config: `dense:bge` (dense, HNSW m=16 ef_construction=64, ef_search 200 (ADR-035))
- config_hash: `eabfd6a53bbbfc38fc32cb876acf65f34dbd5b41307adbba164ab7ba4daf1836`
- search mode: `hnsw`, ef_search 200
- depth: 100 (MRR@100); ranked lists stored to 20
- corpus: id 3, 66581 chunks, corpus_hash `0946c867590bb43611446eb292f3de1c3ca55fb0c6c14d52f9c9e6628ffe9123`
- questions: 7405
- code_version: `01fc093c94b01a610095fd7de65a9cada7740229`
- model_revisions: `{'dataset': {'hotpotqa': '1908d6afbbead072334abe2965f91bd2709910ab'}, 'bge-small-en-v1.5': {'hf_repo': 'BAAI/bge-small-en-v1.5', 'hf_revision': '5c38ec7c405ec4b44b94cc5a9bb96e735b38267a', 'artifact': 'onnx/model.onnx', 'artifact_sha256': '828e1496d7fabb79cfa4dcd84fa38625c0d3d21da474a00f08db0f559940cf35', 'runtime': 'onnx-fp32'}}`
- embeddings_hashes: `{'bge-small-en-v1.5': {'embeddings_hash': 'c962640dc7276b181246f4a4ec59a83febdd2f423b281c5cf45a678d944f57bd', 'question_embeddings_hash': '146f2cd5330e07b3e6cf055bdc9af84b86e4af6815b24668cf0f4d3e966ec367', 'index_params': {'m': 16, 'ef_construction': 64, 'build_id': 'ef536bc507b84566bc32fe9131e0dab1', 'index_oid': 53689, 'index_relfilenode': 53689}}}`
- host: `{'label': 'dev machine', 'cpu_model': 'AMD Ryzen 7 7700 8-Core Processor', 'logical_cpus': 16, 'avx2': True, 'avx512f': True, 'mem_total_mb': 7462, 'container_mem_limit_mb': 3072, 'threads': None, 'python': '3.12.16', 'kernel': '6.6.87.2-microsoft-standard-WSL2', 'postgres': '17.12 (Debian 17.12-1.pgdg12+1)', 'pgvector': '0.8.7'}`
- run_key: `fec77734bee46b1d4dbf8bb8d2ecaa7512cf1fe8968b8ff71c09f34fd28e5fbd`
- duration: 74379 ms; per-query latency (this host) p50 5.044 ms, p95 6.88 ms
- ranx cross-check: `{'status': 'pass', 'tolerance': 1e-09, 'max_abs_diff': 0.0, 'n_values': 88860, 'n_questions': 7405, 'ranx_version': '0.3.21'}`

| metric | overall | bridge | comparison |
|---|---|---|---|
| n | 7405 | 5918 | 1487 |
| recall@1 | 0.4274 | 0.4122 | 0.4879 |
| recall@2 | 0.6495 | 0.5868 | 0.8991 |
| recall@5 | 0.7631 | 0.7120 | 0.9667 |
| recall@10 | 0.8134 | 0.7730 | 0.9744 |
| recall@20 | 0.8497 | 0.8182 | 0.9751 |
| hit@1 | 0.8548 | 0.8244 | 0.9758 |
| hit@2 | 0.9171 | 0.8983 | 0.9919 |
| hit@5 | 0.9541 | 0.9439 | 0.9946 |
| hit@10 | 0.9669 | 0.9600 | 0.9946 |
| hit@20 | 0.9764 | 0.9718 | 0.9946 |
| both_hit@2 | 0.3819 | 0.2753 | 0.8063 |
| both_hit@5 | 0.5722 | 0.4801 | 0.9388 |
| both_hit@10 | 0.6600 | 0.5860 | 0.9543 |
| both_hit@20 | 0.7230 | 0.6646 | 0.9556 |
| mrr | 0.8993 | 0.8779 | 0.9847 |
| ndcg@10 | 0.7802 | 0.7351 | 0.9595 |
