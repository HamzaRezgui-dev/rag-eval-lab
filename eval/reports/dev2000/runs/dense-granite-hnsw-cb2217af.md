# Retrieval run `dense:granite` on `dev2000`

- run id: `cb2217af-d798-489e-8dd0-c201370e79b8`
- config: `dense:granite` (dense, HNSW m=16 ef_construction=64, ef_search 200 (ADR-035))
- config_hash: `79aef98ec21d8f8ab58dc2cecb67c95dee1bd57c4c70e82791c951fdd18ef9fb`
- search mode: `hnsw`, ef_search 200
- depth: 100 (MRR@100); ranked lists stored to 20
- corpus: id 1, 19327 chunks, corpus_hash `8e714d25983f759a910ce21cb930f21031d3fd71a8f7366dd549e2747cb96e99`
- questions: 2000
- code_version: `ca838b9417a082d05fdb9e1696cb50c3c1ada2d5`
- model_revisions: `{'dataset': {'hotpotqa': '1908d6afbbead072334abe2965f91bd2709910ab'}, 'granite-embedding-small-english-r2': {'hf_repo': 'ibm-granite/granite-embedding-small-english-r2', 'hf_revision': '2ab6fa8ea2d674564defd37171ae19079b864b33', 'artifact': 'model.safetensors', 'artifact_sha256': 'dcbfaf2ee50d358763cbc0c08e5b045ecbf6aeb02dc0e86ffb910029bf9ebb5f', 'runtime': 'torch-fp32'}}`
- embeddings_hashes: `{'granite-embedding-small-english-r2': {'embeddings_hash': '94ef29325ef5b1985c2f895357eb5cc8fa04b30475300f307f44f803e961f5cc', 'question_embeddings_hash': 'bd1eea5a1f85b6714e47d06c97181225329a502b538caf9dd0bb68d88a52dade', 'index_params': {'m': 16, 'ef_construction': 64, 'build_id': 'be3c351ab781401c906a0d36186acf23'}}}`
- host: `{'label': 'dev machine', 'cpu_model': 'AMD Ryzen 7 7700 8-Core Processor', 'logical_cpus': 16, 'avx2': True, 'avx512f': True, 'mem_total_mb': 7462, 'container_mem_limit_mb': 3072, 'threads': None, 'python': '3.12.16', 'kernel': '6.6.87.2-microsoft-standard-WSL2', 'postgres': '17.12 (Debian 17.12-1.pgdg12+1)', 'pgvector': '0.8.7'}`
- run_key: `8c78c466f0e941921db365bf327b92dada3579e86b3eba8145d829bc7ef180c1`
- duration: 32129 ms; per-query latency (this host) p50 2.934 ms, p95 5.4 ms
- ranx cross-check: `{'status': 'pass', 'tolerance': 1e-09, 'max_abs_diff': 0.0, 'n_values': 24000, 'n_questions': 2000, 'ranx_version': '0.3.21'}`

| metric | overall | bridge | comparison |
|---|---|---|---|
| n | 2000 | 1598 | 402 |
| recall@1 | 0.4417 | 0.4315 | 0.4826 |
| recall@2 | 0.6800 | 0.6211 | 0.9142 |
| recall@5 | 0.8057 | 0.7597 | 0.9888 |
| recall@10 | 0.8710 | 0.8401 | 0.9938 |
| recall@20 | 0.9075 | 0.8855 | 0.9950 |
| hit@1 | 0.8835 | 0.8630 | 0.9652 |
| hit@2 | 0.9430 | 0.9293 | 0.9975 |
| hit@5 | 0.9775 | 0.9718 | 1.0000 |
| hit@10 | 0.9890 | 0.9862 | 1.0000 |
| hit@20 | 0.9940 | 0.9925 | 1.0000 |
| both_hit@2 | 0.4170 | 0.3129 | 0.8308 |
| both_hit@5 | 0.6340 | 0.5476 | 0.9776 |
| both_hit@10 | 0.7530 | 0.6940 | 0.9876 |
| both_hit@20 | 0.8210 | 0.7785 | 0.9900 |
| mrr | 0.9251 | 0.9107 | 0.9822 |
| ndcg@10 | 0.8231 | 0.7859 | 0.9708 |

Earlier runs with the same run_key (same graph, expected identical):

- `599e0c88-59ac-4962-be6a-428966350333` (2026-12-06T09:38:11.886465+00:00): identical
