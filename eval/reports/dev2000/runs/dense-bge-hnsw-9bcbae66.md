# Retrieval run `dense:bge` on `dev2000`

- run id: `9bcbae66-e24e-438b-ac2c-453b7e03e934`
- config: `dense:bge` (dense, HNSW m=16 ef_construction=64, ef_search 200 (ADR-035))
- config_hash: `eabfd6a53bbbfc38fc32cb876acf65f34dbd5b41307adbba164ab7ba4daf1836`
- search mode: `hnsw`, ef_search 200
- depth: 100 (MRR@100); ranked lists stored to 20
- corpus: id 1, 19327 chunks, corpus_hash `8e714d25983f759a910ce21cb930f21031d3fd71a8f7366dd549e2747cb96e99`
- questions: 2000
- code_version: `ca838b9417a082d05fdb9e1696cb50c3c1ada2d5`
- model_revisions: `{'dataset': {'hotpotqa': '1908d6afbbead072334abe2965f91bd2709910ab'}, 'bge-small-en-v1.5': {'hf_repo': 'BAAI/bge-small-en-v1.5', 'hf_revision': '5c38ec7c405ec4b44b94cc5a9bb96e735b38267a', 'artifact': 'onnx/model.onnx', 'artifact_sha256': '828e1496d7fabb79cfa4dcd84fa38625c0d3d21da474a00f08db0f559940cf35', 'runtime': 'onnx-fp32'}}`
- embeddings_hashes: `{'bge-small-en-v1.5': {'embeddings_hash': 'cfbc23234871d49e09c43f8ea4685abc36ea0ed887274d546957d6c60cba7669', 'question_embeddings_hash': '10b95220b6830ee3cfe7c3e2435066c3037948077939c3ec938864ed15f8b287', 'index_params': {'m': 16, 'ef_construction': 64, 'build_id': '6b284ca5e89f45278532ae92ae5ec086'}}}`
- host: `{'label': 'dev machine', 'cpu_model': 'AMD Ryzen 7 7700 8-Core Processor', 'logical_cpus': 16, 'avx2': True, 'avx512f': True, 'mem_total_mb': 7462, 'container_mem_limit_mb': 3072, 'threads': None, 'python': '3.12.16', 'kernel': '6.6.87.2-microsoft-standard-WSL2', 'postgres': '17.12 (Debian 17.12-1.pgdg12+1)', 'pgvector': '0.8.7'}`
- run_key: `b6ca1ccdb7a8ce0591f4aefd45a44d09a413e027db48c6ca4f2b938ea5633fa4`
- duration: 30311 ms; per-query latency (this host) p50 2.3 ms, p95 3.202 ms
- ranx cross-check: `{'status': 'pass', 'tolerance': 1e-09, 'max_abs_diff': 0.0, 'n_values': 24000, 'n_questions': 2000, 'ranx_version': '0.3.21'}`

| metric | overall | bridge | comparison |
|---|---|---|---|
| n | 2000 | 1598 | 402 |
| recall@1 | 0.4400 | 0.4268 | 0.4925 |
| recall@2 | 0.6927 | 0.6320 | 0.9341 |
| recall@5 | 0.8063 | 0.7610 | 0.9863 |
| recall@10 | 0.8582 | 0.8245 | 0.9925 |
| recall@20 | 0.8935 | 0.8686 | 0.9925 |
| hit@1 | 0.8800 | 0.8536 | 0.9851 |
| hit@2 | 0.9405 | 0.9262 | 0.9975 |
| hit@5 | 0.9710 | 0.9637 | 1.0000 |
| hit@10 | 0.9850 | 0.9812 | 1.0000 |
| hit@20 | 0.9895 | 0.9869 | 1.0000 |
| both_hit@2 | 0.4450 | 0.3379 | 0.8706 |
| both_hit@5 | 0.6415 | 0.5582 | 0.9726 |
| both_hit@10 | 0.7315 | 0.6677 | 0.9851 |
| both_hit@20 | 0.7975 | 0.7503 | 0.9851 |
| mrr | 0.9217 | 0.9040 | 0.9921 |
| ndcg@10 | 0.8195 | 0.7793 | 0.9793 |

Runs on another build of the same HNSW index (rebuilt index, tolerance 0.005 absolute per metric):

- `0aab5894-b866-49e5-a92f-a58f70f54033` (2026-12-06T09:34:25.925961+00:00): max abs metric diff 0.001252, within tolerance
- `f204cb8e-88a0-4ae6-9317-2a6bca3c4cfe` (2026-12-06T09:35:01.805710+00:00): max abs metric diff 0.001252, within tolerance
