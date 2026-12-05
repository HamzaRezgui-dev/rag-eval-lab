# Retrieval run `fts` on `dev2000`

- run id: `d5225db0-532a-46fc-b27f-15f6edc0e4b9`
- config: `fts` (Postgres FTS, OR of question lexemes, ts_rank_cd (lexical, BM25-like but not BM25))
- config_hash: `5c9438f3a36caf76fa3e56d144ec23da4741bec56f60ea52d8724a50b9028371`
- search mode: `fts`
- depth: 100 (MRR@100); ranked lists stored to 20
- corpus: id 1, 19327 chunks, corpus_hash `8e714d25983f759a910ce21cb930f21031d3fd71a8f7366dd549e2747cb96e99`
- questions: 2000
- code_version: `47c064b7400f8f2aaac2c38a28c76cf7c58339c5`
- model_revisions: `{'dataset': {'hotpotqa': '1908d6afbbead072334abe2965f91bd2709910ab'}}`
- embeddings_hashes: `{}`
- host: `{'label': 'dev machine', 'cpu_model': 'AMD Ryzen 7 7700 8-Core Processor', 'logical_cpus': 16, 'avx2': True, 'avx512f': True, 'mem_total_mb': 7462, 'container_mem_limit_mb': 3072, 'threads': None, 'python': '3.12.16', 'kernel': '6.6.87.2-microsoft-standard-WSL2', 'postgres': '17.12 (Debian 17.12-1.pgdg12+1)', 'pgvector': '0.8.7'}`
- run_key: `fba00e47516bf498a8fa2460e423bc937dc3305d70950d15b185014b705ff7c1`
- duration: 349682 ms; per-query latency (this host) p50 128.54 ms, p95 380.116 ms
- ranx cross-check: `{'status': 'pass', 'tolerance': 1e-09, 'max_abs_diff': 0.0, 'n_values': 24000, 'n_questions': 2000, 'ranx_version': '0.3.21'}`

| metric | overall | bridge | comparison |
|---|---|---|---|
| n | 2000 | 1598 | 402 |
| recall@1 | 0.0485 | 0.0510 | 0.0386 |
| recall@2 | 0.0892 | 0.0895 | 0.0883 |
| recall@5 | 0.1800 | 0.1774 | 0.1903 |
| recall@10 | 0.2823 | 0.2719 | 0.3234 |
| recall@20 | 0.4185 | 0.4058 | 0.4689 |
| hit@1 | 0.0970 | 0.1020 | 0.0771 |
| hit@2 | 0.1715 | 0.1715 | 0.1716 |
| hit@5 | 0.3160 | 0.3135 | 0.3259 |
| hit@10 | 0.4665 | 0.4650 | 0.4726 |
| hit@20 | 0.6410 | 0.6389 | 0.6493 |
| both_hit@1 | 0.0000 | 0.0000 | 0.0000 |
| both_hit@2 | 0.0070 | 0.0075 | 0.0050 |
| both_hit@5 | 0.0440 | 0.0413 | 0.0547 |
| both_hit@10 | 0.0980 | 0.0788 | 0.1741 |
| both_hit@20 | 0.1960 | 0.1727 | 0.2886 |
| mrr | 0.2127 | 0.2138 | 0.2083 |
| ndcg@10 | 0.1810 | 0.1776 | 0.1941 |

Earlier runs with the same run_key (reproducibility):

- `975340a0-6a80-4f99-85e2-e2d572efebc5` (2026-12-05T19:53:03.495854+00:00): identical
