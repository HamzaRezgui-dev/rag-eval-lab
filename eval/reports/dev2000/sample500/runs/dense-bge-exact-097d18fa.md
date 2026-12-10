# Retrieval run `dense:bge` (exact) on `dev2000/sample500`

- run id: `097d18fa-73f6-4bb6-b158-7b86831ce845`
- config: `dense:bge` (dense, exact cosine scan (reference; CI uses exact search))
- config_hash: `9aa38c409375286a2d179c19711cc6266b6ab3f57208c8dfc96a939df19a09b9`
- search mode: `exact`
- depth: 100 (MRR@100); ranked lists stored to 20
- corpus: id 1, 19327 chunks, corpus_hash `8e714d25983f759a910ce21cb930f21031d3fd71a8f7366dd549e2747cb96e99`
- questions: 500
- code_version: `dad878c6f05f960c4eedc3b75a8729339b25bb7c`
- model_revisions: `{'dataset': {'hotpotqa': '1908d6afbbead072334abe2965f91bd2709910ab'}, 'bge-small-en-v1.5': {'hf_repo': 'BAAI/bge-small-en-v1.5', 'hf_revision': '5c38ec7c405ec4b44b94cc5a9bb96e735b38267a', 'artifact': 'onnx/model.onnx', 'artifact_sha256': '828e1496d7fabb79cfa4dcd84fa38625c0d3d21da474a00f08db0f559940cf35', 'runtime': 'onnx-fp32'}}`
- embeddings_hashes: `{'bge-small-en-v1.5': {'embeddings_hash': 'cfbc23234871d49e09c43f8ea4685abc36ea0ed887274d546957d6c60cba7669', 'question_embeddings_hash': '10b95220b6830ee3cfe7c3e2435066c3037948077939c3ec938864ed15f8b287'}}`
- host: `{'label': 'dev machine', 'cpu_model': 'AMD Ryzen 7 7700 8-Core Processor', 'logical_cpus': 16, 'avx2': True, 'avx512f': True, 'mem_total_mb': 7462, 'container_mem_limit_mb': 3072, 'threads': None, 'python': '3.12.16', 'kernel': '6.6.87.2-microsoft-standard-WSL2', 'postgres': '17.12 (Debian 17.12-1.pgdg12+1)', 'pgvector': '0.8.7'}`
- run_key: `f8c56e8013c0655dfc03c8a108ece71dfa9b32d58d755b8ab408bfd4f1489805`
- duration: 30426 ms; per-query latency (this host) p50 15.132 ms, p95 17.486 ms
- ranx cross-check: `{'status': 'pass', 'tolerance': 1e-09, 'max_abs_diff': 0.0, 'n_values': 6000, 'n_questions': 500, 'ranx_version': '0.3.21'}`

| metric | overall | bridge | comparison |
|---|---|---|---|
| n | 500 | 400 | 100 |
| recall@1 | 0.4510 | 0.4425 | 0.4850 |
| recall@2 | 0.6980 | 0.6388 | 0.9350 |
| recall@5 | 0.8110 | 0.7662 | 0.9900 |
| recall@10 | 0.8550 | 0.8200 | 0.9950 |
| recall@20 | 0.8950 | 0.8700 | 0.9950 |
| hit@1 | 0.9020 | 0.8850 | 0.9700 |
| hit@2 | 0.9440 | 0.9325 | 0.9900 |
| hit@5 | 0.9760 | 0.9700 | 1.0000 |
| hit@10 | 0.9900 | 0.9875 | 1.0000 |
| hit@20 | 0.9920 | 0.9900 | 1.0000 |
| both_hit@2 | 0.4520 | 0.3450 | 0.8800 |
| both_hit@5 | 0.6460 | 0.5625 | 0.9800 |
| both_hit@10 | 0.7200 | 0.6525 | 0.9900 |
| both_hit@20 | 0.7980 | 0.7500 | 0.9900 |
| mrr | 0.9349 | 0.9228 | 0.9833 |
| ndcg@10 | 0.8252 | 0.7870 | 0.9783 |
