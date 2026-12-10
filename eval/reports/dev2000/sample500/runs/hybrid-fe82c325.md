# Retrieval run `hybrid` (hnsw, ef=200, rrf k=60 cand=50) on `dev2000/sample500`

- run id: `fe82c325-3ddb-4c3f-bcb8-f302b527bbd6`
- config: `hybrid` (RRF (k 60) over Postgres FTS top 50 and dense:bge HNSW top 50 (ef_search 200); the live hybrid config)
- config_hash: `cacf4909265139745133cfbc2a173d2f2c809cfe081b5d0811c2eed60b6967a2`
- search mode: `hnsw`, ef_search 200
- depth: 100 (MRR@100); ranked lists stored to 20
- corpus: id 1, 19327 chunks, corpus_hash `8e714d25983f759a910ce21cb930f21031d3fd71a8f7366dd549e2747cb96e99`
- questions: 500
- code_version: `dad878c6f05f960c4eedc3b75a8729339b25bb7c`
- model_revisions: `{'dataset': {'hotpotqa': '1908d6afbbead072334abe2965f91bd2709910ab'}, 'bge-small-en-v1.5': {'hf_repo': 'BAAI/bge-small-en-v1.5', 'hf_revision': '5c38ec7c405ec4b44b94cc5a9bb96e735b38267a', 'artifact': 'onnx/model.onnx', 'artifact_sha256': '828e1496d7fabb79cfa4dcd84fa38625c0d3d21da474a00f08db0f559940cf35', 'runtime': 'onnx-fp32'}}`
- embeddings_hashes: `{'bge-small-en-v1.5': {'embeddings_hash': 'cfbc23234871d49e09c43f8ea4685abc36ea0ed887274d546957d6c60cba7669', 'question_embeddings_hash': '10b95220b6830ee3cfe7c3e2435066c3037948077939c3ec938864ed15f8b287', 'index_params': {'m': 16, 'ef_construction': 64, 'build_id': 'db962893b5d24ac3be58627044529e96', 'index_oid': 25361, 'index_relfilenode': 25361}}}`
- host: `{'label': 'dev machine', 'cpu_model': 'AMD Ryzen 7 7700 8-Core Processor', 'logical_cpus': 16, 'avx2': True, 'avx512f': True, 'mem_total_mb': 7462, 'container_mem_limit_mb': 3072, 'threads': None, 'python': '3.12.16', 'kernel': '6.6.87.2-microsoft-standard-WSL2', 'postgres': '17.12 (Debian 17.12-1.pgdg12+1)', 'pgvector': '0.8.7'}`
- run_key: `ce7b918e522a3596a489abea86bc0f2a43f6fe0fa124a3b0446054a039af8651`
- duration: 76289 ms; per-query latency (this host) p50 94.487 ms, p95 259.679 ms
- ranx cross-check: `{'status': 'pass', 'tolerance': 1e-09, 'max_abs_diff': 0.0, 'n_values': 6000, 'n_questions': 500, 'ranx_version': '0.3.21'}`

| metric | overall | bridge | comparison |
|---|---|---|---|
| n | 500 | 400 | 100 |
| recall@1 | 0.2820 | 0.2750 | 0.3100 |
| recall@2 | 0.4230 | 0.4100 | 0.4750 |
| recall@5 | 0.6040 | 0.5663 | 0.7550 |
| recall@10 | 0.7680 | 0.7325 | 0.9100 |
| recall@20 | 0.8580 | 0.8237 | 0.9950 |
| hit@1 | 0.5640 | 0.5500 | 0.6200 |
| hit@2 | 0.7220 | 0.7150 | 0.7500 |
| hit@5 | 0.8740 | 0.8575 | 0.9400 |
| hit@10 | 0.9600 | 0.9550 | 0.9800 |
| hit@20 | 0.9860 | 0.9825 | 1.0000 |
| both_hit@2 | 0.1240 | 0.1050 | 0.2000 |
| both_hit@5 | 0.3340 | 0.2750 | 0.5700 |
| both_hit@10 | 0.5760 | 0.5100 | 0.8400 |
| both_hit@20 | 0.7300 | 0.6650 | 0.9900 |
| mrr | 0.7007 | 0.6884 | 0.7500 |
| ndcg@10 | 0.6214 | 0.5950 | 0.7272 |
