# ANN vs exact: `granite-embedding-small-english-r2` on `dev2000`

- questions: 2000, vectors: 19327
- index: `{'m': 16, 'build_id': 'be3c351ab781401c906a0d36186acf23', 'build_ms': 5139, 'index_name': 'chunk_embedding_hnsw_291d9f4d483929a1dfecef71', 'index_bytes': 39591936, 'ef_construction': 64, 'maintenance_work_mem': '192MB', 'parallel_maintenance_workers': 0}`
- exact search: p50 22.678 ms, mean 22.97 ms

| ef_search | overlap@10 | overlap@20 | questions_below_1@10 | questions_below_1@20 | p50_ms | mean_ms |
|---|---|---|---|---|---|---|
| 40 | 0.97915 | 0.9638 | 297 | 757 | 1.345 | 1.357 |
| 100 | 0.99305 | 0.98917 | 119 | 327 | 1.856 | 1.871 |
| 200 | 0.99685 | 0.99585 | 54 | 140 | 2.607 | 2.636 |
