# Retrieval run `dense:granite` on `dev2000`

- run id: `3cd9239d-58b6-4f73-8987-49ad5b064a04`
- config: `dense:granite` (dense, HNSW m=16 ef_construction=64, ef_search 200 (ADR-035))
- config_hash: `79aef98ec21d8f8ab58dc2cecb67c95dee1bd57c4c70e82791c951fdd18ef9fb`
- search mode: `hnsw`, ef_search 200
- depth: 100 (MRR@100); ranked lists stored to 20
- corpus: id 1, 19327 chunks, corpus_hash `8e714d25983f759a910ce21cb930f21031d3fd71a8f7366dd549e2747cb96e99`
- questions: 2000
- code_version: `ca838b9417a082d05fdb9e1696cb50c3c1ada2d5`
- model_revisions: `{'dataset': {'hotpotqa': '1908d6afbbead072334abe2965f91bd2709910ab'}, 'granite-embedding-small-english-r2': {'hf_repo': 'ibm-granite/granite-embedding-small-english-r2', 'hf_revision': '2ab6fa8ea2d674564defd37171ae19079b864b33', 'artifact': 'model.safetensors', 'artifact_sha256': 'dcbfaf2ee50d358763cbc0c08e5b045ecbf6aeb02dc0e86ffb910029bf9ebb5f', 'runtime': 'torch-fp32'}}`
- embeddings_hashes: `{'granite-embedding-small-english-r2': {'embeddings_hash': '94ef29325ef5b1985c2f895357eb5cc8fa04b30475300f307f44f803e961f5cc', 'question_embeddings_hash': 'bd1eea5a1f85b6714e47d06c97181225329a502b538caf9dd0bb68d88a52dade', 'index_params': {'m': 16, 'ef_construction': 64, 'build_id': '34c4ed2cede6452ca8da7d060e799f21'}}}`
- host: `{'label': 'dev machine', 'cpu_model': 'AMD Ryzen 7 7700 8-Core Processor', 'logical_cpus': 16, 'avx2': True, 'avx512f': True, 'mem_total_mb': 7462, 'container_mem_limit_mb': 3072, 'threads': None, 'python': '3.12.16', 'kernel': '6.6.87.2-microsoft-standard-WSL2', 'postgres': '17.12 (Debian 17.12-1.pgdg12+1)', 'pgvector': '0.8.7'}`
- run_key: `9359b70af03ec9762a672bbce02c710222bbf3786c46d5588d2452766b429497`
- duration: 27084 ms; per-query latency (this host) p50 2.085 ms, p95 2.686 ms
- ranx cross-check: `{'status': 'pass', 'tolerance': 1e-09, 'max_abs_diff': 0.0, 'n_values': 24000, 'n_questions': 2000, 'ranx_version': '0.3.21'}`

| metric | overall | bridge | comparison |
|---|---|---|---|
| n | 2000 | 1598 | 402 |
| recall@1 | 0.4417 | 0.4315 | 0.4826 |
| recall@2 | 0.6797 | 0.6211 | 0.9129 |
| recall@5 | 0.8053 | 0.7597 | 0.9863 |
| recall@10 | 0.8702 | 0.8398 | 0.9913 |
| recall@20 | 0.9067 | 0.8852 | 0.9925 |
| hit@1 | 0.8835 | 0.8630 | 0.9652 |
| hit@2 | 0.9430 | 0.9293 | 0.9975 |
| hit@5 | 0.9775 | 0.9718 | 1.0000 |
| hit@10 | 0.9890 | 0.9862 | 1.0000 |
| hit@20 | 0.9940 | 0.9925 | 1.0000 |
| both_hit@2 | 0.4165 | 0.3129 | 0.8284 |
| both_hit@5 | 0.6330 | 0.5476 | 0.9726 |
| both_hit@10 | 0.7515 | 0.6934 | 0.9826 |
| both_hit@20 | 0.8195 | 0.7778 | 0.9851 |
| mrr | 0.9251 | 0.9107 | 0.9822 |
| ndcg@10 | 0.8227 | 0.7858 | 0.9693 |

Runs on another build of the same HNSW index (rebuilt index, tolerance 0.005 absolute per metric):

- `599e0c88-59ac-4962-be6a-428966350333` (2026-12-06T09:38:11.886465+00:00): max abs metric diff 0.004975, within tolerance
- `cb2217af-d798-489e-8dd0-c201370e79b8` (2026-12-06T09:38:48.251827+00:00): max abs metric diff 0.004975, within tolerance
