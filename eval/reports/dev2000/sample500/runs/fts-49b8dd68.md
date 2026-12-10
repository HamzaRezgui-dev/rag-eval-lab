# Retrieval run `fts` (fts) on `dev2000/sample500`

- run id: `49b8dd68-bc0c-4d08-a3d7-cfafbae521dd`
- config: `fts` (Postgres FTS, OR of question lexemes, ts_rank_cd (lexical, BM25-like but not BM25))
- config_hash: `5c9438f3a36caf76fa3e56d144ec23da4741bec56f60ea52d8724a50b9028371`
- search mode: `fts`
- depth: 100 (MRR@100); ranked lists stored to 20
- corpus: id 1, 19327 chunks, corpus_hash `8e714d25983f759a910ce21cb930f21031d3fd71a8f7366dd549e2747cb96e99`
- questions: 500
- code_version: `dad878c6f05f960c4eedc3b75a8729339b25bb7c`
- model_revisions: `{'dataset': {'hotpotqa': '1908d6afbbead072334abe2965f91bd2709910ab'}}`
- embeddings_hashes: `{}`
- host: `{'label': 'dev machine', 'cpu_model': 'AMD Ryzen 7 7700 8-Core Processor', 'logical_cpus': 16, 'avx2': True, 'avx512f': True, 'mem_total_mb': 7462, 'container_mem_limit_mb': 3072, 'threads': None, 'python': '3.12.16', 'kernel': '6.6.87.2-microsoft-standard-WSL2', 'postgres': '17.12 (Debian 17.12-1.pgdg12+1)', 'pgvector': '0.8.7'}`
- run_key: `02b744492f5d772708f21426303707fc9dac39fc7beec96dbd0141d87315c267`
- duration: 77781 ms; per-query latency (this host) p50 91.494 ms, p95 264.395 ms
- ranx cross-check: `{'status': 'pass', 'tolerance': 1e-09, 'max_abs_diff': 0.0, 'n_values': 6000, 'n_questions': 500, 'ranx_version': '0.3.21'}`

| metric | overall | bridge | comparison |
|---|---|---|---|
| n | 500 | 400 | 100 |
| recall@1 | 0.0440 | 0.0488 | 0.0250 |
| recall@2 | 0.0890 | 0.0900 | 0.0850 |
| recall@5 | 0.1900 | 0.1938 | 0.1750 |
| recall@10 | 0.2920 | 0.2838 | 0.3250 |
| recall@20 | 0.4350 | 0.4213 | 0.4900 |
| hit@1 | 0.0880 | 0.0975 | 0.0500 |
| hit@2 | 0.1720 | 0.1725 | 0.1700 |
| hit@5 | 0.3340 | 0.3400 | 0.3100 |
| hit@10 | 0.4820 | 0.4800 | 0.4900 |
| hit@20 | 0.6680 | 0.6600 | 0.7000 |
| both_hit@2 | 0.0060 | 0.0075 | 0.0000 |
| both_hit@5 | 0.0460 | 0.0475 | 0.0400 |
| both_hit@10 | 0.1020 | 0.0875 | 0.1600 |
| both_hit@20 | 0.2020 | 0.1825 | 0.2800 |
| mrr | 0.2141 | 0.2190 | 0.1948 |
| ndcg@10 | 0.1851 | 0.1850 | 0.1854 |
