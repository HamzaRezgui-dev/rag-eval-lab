# Retrieval run `dense:bge` on `dev2000/sample500`

- run id: `b648369b-96f5-41ac-a476-698387d73042`
- config: `dense:bge` (dense, HNSW m=16 ef_construction=64, ef_search 200 (ADR-035))
- config_hash: `eabfd6a53bbbfc38fc32cb876acf65f34dbd5b41307adbba164ab7ba4daf1836`
- search mode: `hnsw`, ef_search 200
- depth: 100 (MRR@100); ranked lists stored to 20
- corpus: id 1, 19327 chunks, corpus_hash `8e714d25983f759a910ce21cb930f21031d3fd71a8f7366dd549e2747cb96e99`
- questions: 500
- code_version: `a0ff69f3d090a261af092945660c90be1258a037`
- model_revisions: `{'dataset': {'hotpotqa': '1908d6afbbead072334abe2965f91bd2709910ab'}, 'bge-small-en-v1.5': {'hf_repo': 'BAAI/bge-small-en-v1.5', 'hf_revision': '5c38ec7c405ec4b44b94cc5a9bb96e735b38267a', 'artifact': 'onnx/model.onnx', 'artifact_sha256': '828e1496d7fabb79cfa4dcd84fa38625c0d3d21da474a00f08db0f559940cf35', 'runtime': 'onnx-fp32'}}`
- embeddings_hashes: `{'bge-small-en-v1.5': {'embeddings_hash': 'cfbc23234871d49e09c43f8ea4685abc36ea0ed887274d546957d6c60cba7669', 'question_embeddings_hash': '10b95220b6830ee3cfe7c3e2435066c3037948077939c3ec938864ed15f8b287', 'index_params': {'m': 16, 'ef_construction': 64, 'build_id': 'ba27f207716f4ede889c166f63141d81', 'index_oid': 25361, 'index_relfilenode': 25361}}}`
- host: `{'label': 'dev machine', 'cpu_model': 'AMD Ryzen 7 7700 8-Core Processor', 'logical_cpus': 16, 'avx2': True, 'avx512f': True, 'mem_total_mb': 7462, 'container_mem_limit_mb': 3072, 'threads': None, 'python': '3.12.16', 'kernel': '6.6.87.2-microsoft-standard-WSL2', 'postgres': '17.12 (Debian 17.12-1.pgdg12+1)', 'pgvector': '0.8.7'}`
- run_key: `15866ca6b232da076f4d8e54644e4b41efaf52fca9f3ace5de1fbe34c9cbeb16`
- duration: 29732 ms; per-query latency (this host) p50 2.733 ms, p95 3.608 ms
- ranx cross-check: `{'status': 'pass', 'tolerance': 1e-09, 'max_abs_diff': 0.0, 'n_values': 6000, 'n_questions': 500, 'ranx_version': '0.3.21'}`

| metric | overall | bridge | comparison |
|---|---|---|---|
| n | 500 | 400 | 100 |
| recall@1 | 0.4480 | 0.4387 | 0.4850 |
| recall@2 | 0.6920 | 0.6350 | 0.9200 |
| recall@5 | 0.8050 | 0.7625 | 0.9750 |
| recall@10 | 0.8480 | 0.8150 | 0.9800 |
| recall@20 | 0.8890 | 0.8662 | 0.9800 |
| hit@1 | 0.8960 | 0.8775 | 0.9700 |
| hit@2 | 0.9380 | 0.9250 | 0.9900 |
| hit@5 | 0.9700 | 0.9625 | 1.0000 |
| hit@10 | 0.9840 | 0.9800 | 1.0000 |
| hit@20 | 0.9860 | 0.9825 | 1.0000 |
| both_hit@2 | 0.4460 | 0.3450 | 0.8500 |
| both_hit@5 | 0.6400 | 0.5625 | 0.9500 |
| both_hit@10 | 0.7120 | 0.6500 | 0.9600 |
| both_hit@20 | 0.7920 | 0.7500 | 0.9600 |
| mrr | 0.9289 | 0.9153 | 0.9833 |
| ndcg@10 | 0.8189 | 0.7819 | 0.9667 |
