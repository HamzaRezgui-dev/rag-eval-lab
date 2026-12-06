# Retrieval run `hybrid` on `dev2000`

- run id: `5292f1d0-8c28-4984-8df7-663113dd5591`
- config: `hybrid` (RRF (k 60) over Postgres FTS top 50 and dense:bge exact top 50 (reference; the CI gate uses exact search))
- config_hash: `637aa572e9f6e245c5da82bd0ed72915df7f979e525e0f835eb886f171a42a38`
- search mode: `exact`
- depth: 100 (MRR@100); ranked lists stored to 20
- corpus: id 1, 19327 chunks, corpus_hash `8e714d25983f759a910ce21cb930f21031d3fd71a8f7366dd549e2747cb96e99`
- questions: 2000
- code_version: `5c03c333dcc6282d19b374d69a8395ae90256792`
- model_revisions: `{'dataset': {'hotpotqa': '1908d6afbbead072334abe2965f91bd2709910ab'}, 'bge-small-en-v1.5': {'hf_repo': 'BAAI/bge-small-en-v1.5', 'hf_revision': '5c38ec7c405ec4b44b94cc5a9bb96e735b38267a', 'artifact': 'onnx/model.onnx', 'artifact_sha256': '828e1496d7fabb79cfa4dcd84fa38625c0d3d21da474a00f08db0f559940cf35', 'runtime': 'onnx-fp32'}}`
- embeddings_hashes: `{'bge-small-en-v1.5': {'embeddings_hash': 'cfbc23234871d49e09c43f8ea4685abc36ea0ed887274d546957d6c60cba7669', 'question_embeddings_hash': '10b95220b6830ee3cfe7c3e2435066c3037948077939c3ec938864ed15f8b287'}}`
- host: `{'label': 'dev machine', 'cpu_model': 'AMD Ryzen 7 7700 8-Core Processor', 'logical_cpus': 16, 'avx2': True, 'avx512f': True, 'mem_total_mb': 7462, 'container_mem_limit_mb': 3072, 'threads': None, 'python': '3.12.16', 'kernel': '6.6.87.2-microsoft-standard-WSL2', 'postgres': '17.12 (Debian 17.12-1.pgdg12+1)', 'pgvector': '0.8.7'}`
- run_key: `6357bac3a53b42fc0170c5ed28adeaaf4019b66505f811a2465b7dc7281eb09c`
- duration: 343845 ms; per-query latency (this host) p50 134.585 ms, p95 350.917 ms
- ranx cross-check: `{'status': 'pass', 'tolerance': 1e-09, 'max_abs_diff': 0.0, 'n_values': 24000, 'n_questions': 2000, 'ranx_version': '0.3.21'}`

| metric | overall | bridge | comparison |
|---|---|---|---|
| n | 2000 | 1598 | 402 |
| recall@1 | 0.2685 | 0.2603 | 0.3010 |
| recall@2 | 0.4123 | 0.3942 | 0.4838 |
| recall@5 | 0.6178 | 0.5785 | 0.7736 |
| recall@10 | 0.7748 | 0.7328 | 0.9415 |
| recall@20 | 0.8682 | 0.8351 | 1.0000 |
| hit@1 | 0.5370 | 0.5207 | 0.6020 |
| hit@2 | 0.6995 | 0.6846 | 0.7587 |
| hit@5 | 0.8825 | 0.8680 | 0.9403 |
| hit@10 | 0.9630 | 0.9568 | 0.9876 |
| hit@20 | 0.9885 | 0.9856 | 1.0000 |
| both_hit@2 | 0.1250 | 0.1039 | 0.2090 |
| both_hit@5 | 0.3530 | 0.2891 | 0.6070 |
| both_hit@10 | 0.5865 | 0.5088 | 0.8955 |
| both_hit@20 | 0.7480 | 0.6846 | 1.0000 |
| mrr | 0.6830 | 0.6686 | 0.7402 |
| ndcg@10 | 0.6169 | 0.5863 | 0.7386 |
