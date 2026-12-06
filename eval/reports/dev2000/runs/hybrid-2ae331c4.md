# Retrieval run `hybrid` on `dev2000`

- run id: `2ae331c4-965e-46f1-ac38-4bb606019e06`
- config: `hybrid` (RRF (k 60) over Postgres FTS top 50 and dense:bge HNSW top 50 (ef_search 200); the live hybrid config)
- config_hash: `cacf4909265139745133cfbc2a173d2f2c809cfe081b5d0811c2eed60b6967a2`
- search mode: `hnsw`, ef_search 200
- depth: 100 (MRR@100); ranked lists stored to 20
- corpus: id 1, 19327 chunks, corpus_hash `8e714d25983f759a910ce21cb930f21031d3fd71a8f7366dd549e2747cb96e99`
- questions: 2000
- code_version: `5c03c333dcc6282d19b374d69a8395ae90256792`
- model_revisions: `{'dataset': {'hotpotqa': '1908d6afbbead072334abe2965f91bd2709910ab'}, 'bge-small-en-v1.5': {'hf_repo': 'BAAI/bge-small-en-v1.5', 'hf_revision': '5c38ec7c405ec4b44b94cc5a9bb96e735b38267a', 'artifact': 'onnx/model.onnx', 'artifact_sha256': '828e1496d7fabb79cfa4dcd84fa38625c0d3d21da474a00f08db0f559940cf35', 'runtime': 'onnx-fp32'}}`
- embeddings_hashes: `{'bge-small-en-v1.5': {'embeddings_hash': 'cfbc23234871d49e09c43f8ea4685abc36ea0ed887274d546957d6c60cba7669', 'question_embeddings_hash': '10b95220b6830ee3cfe7c3e2435066c3037948077939c3ec938864ed15f8b287', 'index_params': {'m': 16, 'ef_construction': 64, 'build_id': 'ec1209c35ea74b41ae101c25cff3692a', 'index_oid': 25361, 'index_relfilenode': 25361}}}`
- host: `{'label': 'dev machine', 'cpu_model': 'AMD Ryzen 7 7700 8-Core Processor', 'logical_cpus': 16, 'avx2': True, 'avx512f': True, 'mem_total_mb': 7462, 'container_mem_limit_mb': 3072, 'threads': None, 'python': '3.12.16', 'kernel': '6.6.87.2-microsoft-standard-WSL2', 'postgres': '17.12 (Debian 17.12-1.pgdg12+1)', 'pgvector': '0.8.7'}`
- run_key: `106b4973e86ea063ca2cfc621a51c593415b52be1752701a93aa1ccef9bd5dab`
- duration: 308085 ms; per-query latency (this host) p50 115.943 ms, p95 335.816 ms
- ranx cross-check: `{'status': 'pass', 'tolerance': 1e-09, 'max_abs_diff': 0.0, 'n_values': 24000, 'n_questions': 2000, 'ranx_version': '0.3.21'}`

| metric | overall | bridge | comparison |
|---|---|---|---|
| n | 2000 | 1598 | 402 |
| recall@1 | 0.2682 | 0.2597 | 0.3022 |
| recall@2 | 0.4108 | 0.3917 | 0.4863 |
| recall@5 | 0.6160 | 0.5770 | 0.7711 |
| recall@10 | 0.7708 | 0.7297 | 0.9341 |
| recall@20 | 0.8648 | 0.8317 | 0.9963 |
| hit@1 | 0.5365 | 0.5194 | 0.6045 |
| hit@2 | 0.6975 | 0.6815 | 0.7612 |
| hit@5 | 0.8800 | 0.8648 | 0.9403 |
| hit@10 | 0.9605 | 0.9537 | 0.9876 |
| hit@20 | 0.9860 | 0.9825 | 1.0000 |
| both_hit@2 | 0.1240 | 0.1020 | 0.2114 |
| both_hit@5 | 0.3520 | 0.2891 | 0.6020 |
| both_hit@10 | 0.5810 | 0.5056 | 0.8806 |
| both_hit@20 | 0.7435 | 0.6809 | 0.9925 |
| mrr | 0.6815 | 0.6663 | 0.7421 |
| ndcg@10 | 0.6145 | 0.5839 | 0.7360 |

Earlier runs with the same run_key (same graph, expected identical):

- `3b64cfa7-e041-49c9-826a-c3d8b035f76f` (2026-12-06T18:50:11.379580+00:00): identical
