# Retrieval run `hybrid_rerank` (hnsw, ef=200, rrf k=60 cand=50, rerank top 10) on `dev2000/sample500`

- run id: `f86a0e8f-d73a-46a4-8eba-f4b3d4f21188`
- config: `hybrid_rerank` (hybrid (RRF k 60, FTS + dense:bge HNSW top 50, ef_search 200), top 10 reranked by granite-embedding-reranker-english-r2 (offline only, ADR-027))
- config_hash: `573d99093a370d1217d6d377db664c482e56a9ea7b76ec93543267d20a64adc8`
- search mode: `hnsw`, ef_search 200
- depth: 100 (MRR@100); ranked lists stored to 20
- corpus: id 1, 19327 chunks, corpus_hash `8e714d25983f759a910ce21cb930f21031d3fd71a8f7366dd549e2747cb96e99`
- questions: 500
- code_version: `dad878c6f05f960c4eedc3b75a8729339b25bb7c`
- model_revisions: `{'dataset': {'hotpotqa': '1908d6afbbead072334abe2965f91bd2709910ab'}, 'granite-reranker': {'hf_repo': 'ibm-granite/granite-embedding-reranker-english-r2', 'hf_revision': 'd09d3d6971b689bf9c23839e45a470874d46e13a', 'artifact': 'model.safetensors', 'artifact_sha256': 'e72c8f7087dbfbdbfb9d75077f7b7b05b01b459730f735b468cbde71d66090e6', 'runtime': 'torch-fp32', 'max_length': 512, 'batch_size': 16, 'max_batch_tokens': 4096, 'batching': 'sorted by token length, bounded by count and padded tokens'}, 'bge-small-en-v1.5': {'hf_repo': 'BAAI/bge-small-en-v1.5', 'hf_revision': '5c38ec7c405ec4b44b94cc5a9bb96e735b38267a', 'artifact': 'onnx/model.onnx', 'artifact_sha256': '828e1496d7fabb79cfa4dcd84fa38625c0d3d21da474a00f08db0f559940cf35', 'runtime': 'onnx-fp32'}}`
- embeddings_hashes: `{'bge-small-en-v1.5': {'embeddings_hash': 'cfbc23234871d49e09c43f8ea4685abc36ea0ed887274d546957d6c60cba7669', 'question_embeddings_hash': '10b95220b6830ee3cfe7c3e2435066c3037948077939c3ec938864ed15f8b287', 'index_params': {'m': 16, 'ef_construction': 64, 'build_id': 'db962893b5d24ac3be58627044529e96', 'index_oid': 25361, 'index_relfilenode': 25361}}}`
- host: `{'label': 'dev machine', 'cpu_model': 'AMD Ryzen 7 7700 8-Core Processor', 'logical_cpus': 16, 'avx2': True, 'avx512f': True, 'mem_total_mb': 7462, 'container_mem_limit_mb': 3072, 'threads': 16, 'python': '3.12.16', 'kernel': '6.6.87.2-microsoft-standard-WSL2', 'postgres': '17.12 (Debian 17.12-1.pgdg12+1)', 'pgvector': '0.8.7'}`
- run_key: `a0289a2759c0f7a6e9aa168e144bda83a3438b011c3280aba48c266fce2de0d7`
- duration: 939949 ms; per-query latency (this host) p50 1780.791 ms, p95 2759.148 ms
- ranx cross-check: `{'status': 'pass', 'tolerance': 1e-09, 'max_abs_diff': 0.0, 'n_values': 6000, 'n_questions': 500, 'ranx_version': '0.3.21'}`

| metric | overall | bridge | comparison |
|---|---|---|---|
| n | 500 | 400 | 100 |
| recall@1 | 0.4580 | 0.4500 | 0.4900 |
| recall@2 | 0.7150 | 0.6700 | 0.8950 |
| recall@5 | 0.7630 | 0.7262 | 0.9100 |
| recall@10 | 0.7680 | 0.7325 | 0.9100 |
| recall@20 | 0.8580 | 0.8237 | 0.9950 |
| hit@1 | 0.9160 | 0.9000 | 0.9800 |
| hit@2 | 0.9520 | 0.9450 | 0.9800 |
| hit@5 | 0.9600 | 0.9550 | 0.9800 |
| hit@10 | 0.9600 | 0.9550 | 0.9800 |
| hit@20 | 0.9860 | 0.9825 | 1.0000 |
| both_hit@2 | 0.4780 | 0.3950 | 0.8100 |
| both_hit@5 | 0.5660 | 0.4975 | 0.8400 |
| both_hit@10 | 0.5760 | 0.5100 | 0.8400 |
| both_hit@20 | 0.7300 | 0.6650 | 0.9900 |
| mrr | 0.9384 | 0.9276 | 0.9815 |
| ndcg@10 | 0.7913 | 0.7582 | 0.9234 |
