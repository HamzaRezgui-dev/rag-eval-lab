# ANN vs exact: `bge-small-en-v1.5` on `dev2000`

- questions: 2000, vectors: 19327
- index: `{'m': 16, 'build_ms': 4122, 'index_name': 'chunk_embedding_hnsw_bge_small_en_v1_5', 'index_bytes': 39591936, 'ef_construction': 64, 'maintenance_work_mem': '192MB', 'parallel_maintenance_workers': 0}`
- exact search: p50 28.684 ms, mean 29.078 ms

| ef_search | overlap@10 | overlap@20 | questions_below_1@10 | questions_below_1@20 | p50_ms | mean_ms |
|---|---|---|---|---|---|---|
| 40 | 0.9644 | 0.9519 | 433 | 893 | 1.486 | 1.637 |
| 100 | 0.98905 | 0.98528 | 183 | 412 | 2.155 | 2.299 |
| 200 | 0.99555 | 0.9939 | 82 | 198 | 2.932 | 3.043 |
