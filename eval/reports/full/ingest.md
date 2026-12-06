# Ingest report: `full`

- dataset revision: `1908d6afbbead072334abe2965f91bd2709910ab`
- corpus_hash: `0946c867590bb43611446eb292f3de1c3ca55fb0c6c14d52f9c9e6628ffe9123`
- questions: 7405 ({'bridge': 5918, 'comparison': 1487})
- paragraph slots seen: 73700
- documents after dedup: 66581 (7119 duplicates merged)
- titles with differing text (kept as separate documents): 0
- gold links: 14810; supporting facts with a missing title: 0; invalid sentence ids: 1
- result: dry run, not loaded
- container peak memory: 462 MB

Token lengths of the embedded document text (`title. paragraph`):

| tokenizer | n | min | p50 | p90 | p99 | max | mean | limit | over limit |
|---|---|---|---|---|---|---|---|---|---|
| bge-small-en-v1.5 (with special tokens) | 66581 | 14 | 112 | 205 | 345 | 1852 | 123.9 | 512 | 105 |
| granite-embedding-small-english-r2 (with special tokens) | 66581 | 15 | 116 | 212 | 359 | 1893 | 129.0 | 8192 | 0 |
| granite-4.0-micro generator (no special tokens) | 66581 | 15 | 116 | 211 | 360 | 1902 | 128.2 | 256 | 3089 |

Limits: bge truncates at 512 tokens, granite-r2 at 8192; the generator column counts passages over the 256-token per-passage prompt cap (ADR-026).
Tokenizer revisions: `{'bge': '5c38ec7c405ec4b44b94cc5a9bb96e735b38267a', 'granite': '2ab6fa8ea2d674564defd37171ae19079b864b33', 'gen': '56111ae135df9c53a78c99028e7bc24035a9e979'}`
