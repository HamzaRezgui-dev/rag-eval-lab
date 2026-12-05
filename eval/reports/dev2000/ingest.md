# Ingest report: `dev2000`

- dataset revision: `1908d6afbbead072334abe2965f91bd2709910ab`
- corpus_hash: `8e714d25983f759a910ce21cb930f21031d3fd71a8f7366dd549e2747cb96e99`
- questions: 2000 ({'bridge': 1598, 'comparison': 402})
- paragraph slots seen: 19936
- documents after dedup: 19327 (609 duplicates merged)
- titles with differing text (kept as separate documents): 0
- gold links: 4000; supporting facts with a missing title: 0; invalid sentence ids: 1
- result: loaded
- container peak memory: 300 MB

Token lengths of the embedded document text (`title. paragraph`):

| tokenizer | n | min | p50 | p90 | p99 | max | mean | limit | over limit |
|---|---|---|---|---|---|---|---|---|---|
| bge-small-en-v1.5 (with special tokens) | 19327 | 14 | 113 | 209 | 355 | 1852 | 125.7 | 512 | 38 |
| granite-embedding-small-english-r2 (with special tokens) | 19327 | 15 | 118 | 216 | 368 | 1893 | 130.9 | 8192 | 0 |
| granite-4.0-micro generator (no special tokens) | 19327 | 15 | 117 | 215 | 368 | 1902 | 130.1 | 256 | 985 |

Limits: bge truncates at 512 tokens, granite-r2 at 8192; the generator column counts passages over the 256-token per-passage prompt cap (ADR-026).
Tokenizer revisions: `{'bge': '5c38ec7c405ec4b44b94cc5a9bb96e735b38267a', 'granite': '2ab6fa8ea2d674564defd37171ae19079b864b33', 'gen': '56111ae135df9c53a78c99028e7bc24035a9e979'}`
