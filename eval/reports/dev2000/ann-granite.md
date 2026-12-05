# ANN vs exact: `granite-embedding-small-english-r2` on `dev2000`

- questions: 2000, vectors: 19327
- index: `{'m': 16, 'build_ms': 7886, 'index_name': 'chunk_embedding_hnsw_granite_embedding_small_english_r2', 'index_bytes': 39591936, 'ef_construction': 64, 'maintenance_work_mem': '192MB', 'parallel_maintenance_workers': 0}`
- exact search: p50 28.633 ms, mean 28.885 ms

| ef_search | overlap@10 | overlap@20 | questions_below_1@10 | questions_below_1@20 | p50_ms | mean_ms |
|---|---|---|---|---|---|---|
| 40 | 0.9787 | 0.96298 | 290 | 757 | 1.606 | 1.681 |
| 100 | 0.993 | 0.98892 | 121 | 332 | 2.169 | 2.254 |
| 200 | 0.9968 | 0.99583 | 54 | 138 | 3.144 | 3.272 |
