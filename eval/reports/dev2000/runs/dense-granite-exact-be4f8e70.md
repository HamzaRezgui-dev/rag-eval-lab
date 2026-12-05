# Retrieval run `dense:granite` on `dev2000`

- run id: `be4f8e70-72c8-428a-98d7-6c244238a1da`
- config: `dense:granite` (dense, exact cosine scan (reference; CI uses exact search))
- config_hash: `a44603b59ad137e9b7d8437cc1e13fda7e541fa3c4bda7178f212f2a65f0b3b6`
- search mode: `exact`
- depth: 100 (MRR@100); ranked lists stored to 20
- corpus: id 1, 19327 chunks, corpus_hash `8e714d25983f759a910ce21cb930f21031d3fd71a8f7366dd549e2747cb96e99`
- questions: 2000
- code_version: `47c064b7400f8f2aaac2c38a28c76cf7c58339c5`
- model_revisions: `{'dataset': {'hotpotqa': '1908d6afbbead072334abe2965f91bd2709910ab'}, 'granite-embedding-small-english-r2': {'hf_repo': 'ibm-granite/granite-embedding-small-english-r2', 'hf_revision': '2ab6fa8ea2d674564defd37171ae19079b864b33', 'artifact': 'model.safetensors', 'artifact_sha256': 'dcbfaf2ee50d358763cbc0c08e5b045ecbf6aeb02dc0e86ffb910029bf9ebb5f', 'runtime': 'torch-fp32'}}`
- embeddings_hashes: `{'granite-embedding-small-english-r2': {'embeddings_hash': '94ef29325ef5b1985c2f895357eb5cc8fa04b30475300f307f44f803e961f5cc', 'question_embeddings_hash': 'bd1eea5a1f85b6714e47d06c97181225329a502b538caf9dd0bb68d88a52dade'}}`
- host: `{'label': 'dev machine', 'cpu_model': 'AMD Ryzen 7 7700 8-Core Processor', 'logical_cpus': 16, 'avx2': True, 'avx512f': True, 'mem_total_mb': 7462, 'container_mem_limit_mb': 3072, 'threads': None, 'python': '3.12.16', 'kernel': '6.6.87.2-microsoft-standard-WSL2', 'postgres': '17.12 (Debian 17.12-1.pgdg12+1)', 'pgvector': '0.8.7'}`
- run_key: `bbf3564db0d28eca1ae8dd56c83ff44298bab18eab7b64330e82c37fcd7387b4`
- duration: 97970 ms; per-query latency (this host) p50 30.777 ms, p95 36.911 ms
- ranx cross-check: `{'status': 'pass', 'tolerance': 1e-09, 'max_abs_diff': 0.0, 'n_values': 24000, 'n_questions': 2000, 'ranx_version': '0.3.21'}`

| metric | overall | bridge | comparison |
|---|---|---|---|
| n | 2000 | 1598 | 402 |
| recall@1 | 0.4425 | 0.4324 | 0.4826 |
| recall@2 | 0.6815 | 0.6220 | 0.9179 |
| recall@5 | 0.8077 | 0.7613 | 0.9925 |
| recall@10 | 0.8735 | 0.8423 | 0.9975 |
| recall@20 | 0.9105 | 0.8880 | 1.0000 |
| hit@1 | 0.8850 | 0.8648 | 0.9652 |
| hit@2 | 0.9445 | 0.9312 | 0.9975 |
| hit@5 | 0.9785 | 0.9731 | 1.0000 |
| hit@10 | 0.9910 | 0.9887 | 1.0000 |
| hit@20 | 0.9955 | 0.9944 | 1.0000 |
| both_hit@1 | 0.0000 | 0.0000 | 0.0000 |
| both_hit@2 | 0.4185 | 0.3129 | 0.8383 |
| both_hit@5 | 0.6370 | 0.5494 | 0.9851 |
| both_hit@10 | 0.7560 | 0.6959 | 0.9950 |
| both_hit@20 | 0.8255 | 0.7816 | 1.0000 |
| mrr | 0.9265 | 0.9125 | 0.9822 |
| ndcg@10 | 0.8251 | 0.7877 | 0.9737 |

Earlier runs with the same run_key (reproducibility):

- `e1845267-a221-4d98-96b8-e27a2199bd5c` (2026-12-05T20:08:25.507741+00:00): identical
