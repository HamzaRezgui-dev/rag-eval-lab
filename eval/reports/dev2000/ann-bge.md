# ANN vs exact: `bge-small-en-v1.5` on `dev2000`

- questions: 2000, vectors: 19327
- index: `{'m': 16, 'build_id': 'f239dfe1725645e08b8aa3ef476eb2a0', 'build_ms': 5613, 'index_name': 'chunk_embedding_hnsw_17b5ffc9615b6ba71725313a', 'index_bytes': 39591936, 'ef_construction': 64, 'maintenance_work_mem': '192MB', 'parallel_maintenance_workers': 0}`
- exact search: p50 23.071 ms, mean 23.355 ms

| ef_search | overlap@10 | overlap@20 | questions_below_1@10 | questions_below_1@20 | p50_ms | mean_ms |
|---|---|---|---|---|---|---|
| 40 | 0.96525 | 0.95233 | 434 | 887 | 1.312 | 1.323 |
| 100 | 0.9892 | 0.98528 | 183 | 412 | 1.736 | 1.753 |
| 200 | 0.99555 | 0.99387 | 82 | 201 | 2.391 | 2.414 |
