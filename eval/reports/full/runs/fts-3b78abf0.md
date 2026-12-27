# Retrieval run `fts` (fts) on `full`

- run id: `3b78abf0-2a0a-4855-9fee-f145dea34522`
- config: `fts` (Postgres FTS, OR of question lexemes, ts_rank_cd (lexical, BM25-like but not BM25))
- config_hash: `5c9438f3a36caf76fa3e56d144ec23da4741bec56f60ea52d8724a50b9028371`
- search mode: `fts`
- depth: 100 (MRR@100); ranked lists stored to 20
- corpus: id 3, 66581 chunks, corpus_hash `0946c867590bb43611446eb292f3de1c3ca55fb0c6c14d52f9c9e6628ffe9123`
- questions: 7405
- code_version: `01fc093c94b01a610095fd7de65a9cada7740229`
- model_revisions: `{'dataset': {'hotpotqa': '1908d6afbbead072334abe2965f91bd2709910ab'}}`
- embeddings_hashes: `{}`
- host: `{'label': 'dev machine', 'cpu_model': 'AMD Ryzen 7 7700 8-Core Processor', 'logical_cpus': 16, 'avx2': True, 'avx512f': True, 'mem_total_mb': 7462, 'container_mem_limit_mb': 3072, 'threads': None, 'python': '3.12.16', 'kernel': '6.6.87.2-microsoft-standard-WSL2', 'postgres': '17.12 (Debian 17.12-1.pgdg12+1)', 'pgvector': '0.8.7'}`
- run_key: `5e196b882ea4ff96fe02c8049756fc750f06d857764eb3cd928b1bc94dbb17f5`
- duration: 3170745 ms; per-query latency (this host) p50 352.365 ms, p95 1074.145 ms
- ranx cross-check: `{'status': 'pass', 'tolerance': 1e-09, 'max_abs_diff': 0.0, 'n_values': 88860, 'n_questions': 7405, 'ranx_version': '0.3.21'}`

| metric | overall | bridge | comparison |
|---|---|---|---|
| n | 7405 | 5918 | 1487 |
| recall@1 | 0.0278 | 0.0296 | 0.0208 |
| recall@2 | 0.0515 | 0.0537 | 0.0427 |
| recall@5 | 0.1063 | 0.1087 | 0.0968 |
| recall@10 | 0.1720 | 0.1713 | 0.1745 |
| recall@20 | 0.2653 | 0.2582 | 0.2935 |
| hit@1 | 0.0556 | 0.0591 | 0.0417 |
| hit@2 | 0.1010 | 0.1056 | 0.0827 |
| hit@5 | 0.1964 | 0.2013 | 0.1769 |
| hit@10 | 0.3026 | 0.3053 | 0.2919 |
| hit@20 | 0.4398 | 0.4373 | 0.4499 |
| both_hit@2 | 0.0020 | 0.0019 | 0.0027 |
| both_hit@5 | 0.0163 | 0.0162 | 0.0168 |
| both_hit@10 | 0.0413 | 0.0373 | 0.0572 |
| both_hit@20 | 0.0907 | 0.0791 | 0.1372 |
| mrr | 0.1350 | 0.1382 | 0.1225 |
| ndcg@10 | 0.1080 | 0.1094 | 0.1023 |
