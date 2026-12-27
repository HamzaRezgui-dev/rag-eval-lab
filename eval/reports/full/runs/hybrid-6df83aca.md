# Retrieval run `hybrid` (hnsw, ef=200, rrf k=60 cand=50) on `full`

- run id: `6df83aca-c14c-449c-aab1-9d698d3d945b`
- config: `hybrid` (RRF (k 60) over Postgres FTS top 50 and dense:bge HNSW top 50 (ef_search 200); the live hybrid config)
- config_hash: `cacf4909265139745133cfbc2a173d2f2c809cfe081b5d0811c2eed60b6967a2`
- search mode: `hnsw`, ef_search 200
- depth: 100 (MRR@100); ranked lists stored to 20
- corpus: id 3, 66581 chunks, corpus_hash `0946c867590bb43611446eb292f3de1c3ca55fb0c6c14d52f9c9e6628ffe9123`
- questions: 7405
- code_version: `01fc093c94b01a610095fd7de65a9cada7740229`
- model_revisions: `{'dataset': {'hotpotqa': '1908d6afbbead072334abe2965f91bd2709910ab'}, 'bge-small-en-v1.5': {'hf_repo': 'BAAI/bge-small-en-v1.5', 'hf_revision': '5c38ec7c405ec4b44b94cc5a9bb96e735b38267a', 'artifact': 'onnx/model.onnx', 'artifact_sha256': '828e1496d7fabb79cfa4dcd84fa38625c0d3d21da474a00f08db0f559940cf35', 'runtime': 'onnx-fp32'}}`
- embeddings_hashes: `{'bge-small-en-v1.5': {'embeddings_hash': 'c962640dc7276b181246f4a4ec59a83febdd2f423b281c5cf45a678d944f57bd', 'question_embeddings_hash': '146f2cd5330e07b3e6cf055bdc9af84b86e4af6815b24668cf0f4d3e966ec367', 'index_params': {'m': 16, 'ef_construction': 64, 'build_id': 'ef536bc507b84566bc32fe9131e0dab1', 'index_oid': 53689, 'index_relfilenode': 53689}}}`
- host: `{'label': 'dev machine', 'cpu_model': 'AMD Ryzen 7 7700 8-Core Processor', 'logical_cpus': 16, 'avx2': True, 'avx512f': True, 'mem_total_mb': 7462, 'container_mem_limit_mb': 3072, 'threads': None, 'python': '3.12.16', 'kernel': '6.6.87.2-microsoft-standard-WSL2', 'postgres': '17.12 (Debian 17.12-1.pgdg12+1)', 'pgvector': '0.8.7'}`
- run_key: `41cb1aa43324280cc1cc8598e683fe533c1af044638cd7d3faae590ecc51dd80`
- duration: 3275476 ms; per-query latency (this host) p50 365.618 ms, p95 1093.037 ms
- ranx cross-check: `{'status': 'pass', 'tolerance': 1e-09, 'max_abs_diff': 0.0, 'n_values': 88860, 'n_questions': 7405, 'ranx_version': '0.3.21'}`

| metric | overall | bridge | comparison |
|---|---|---|---|
| n | 7405 | 5918 | 1487 |
| recall@1 | 0.2295 | 0.2235 | 0.2535 |
| recall@2 | 0.3612 | 0.3460 | 0.4220 |
| recall@5 | 0.5818 | 0.5407 | 0.7451 |
| recall@10 | 0.7395 | 0.6918 | 0.9294 |
| recall@20 | 0.8196 | 0.7803 | 0.9761 |
| hit@1 | 0.4590 | 0.4469 | 0.5071 |
| hit@2 | 0.6471 | 0.6288 | 0.7202 |
| hit@5 | 0.8537 | 0.8346 | 0.9301 |
| hit@10 | 0.9433 | 0.9327 | 0.9852 |
| hit@20 | 0.9722 | 0.9665 | 0.9946 |
| both_hit@2 | 0.0754 | 0.0632 | 0.1237 |
| both_hit@5 | 0.3098 | 0.2469 | 0.5602 |
| both_hit@10 | 0.5357 | 0.4508 | 0.8736 |
| both_hit@20 | 0.6671 | 0.5941 | 0.9576 |
| mrr | 0.6258 | 0.6115 | 0.6824 |
| ndcg@10 | 0.5677 | 0.5361 | 0.6931 |
