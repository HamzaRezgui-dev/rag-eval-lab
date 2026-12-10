# Paired comparison, per question

- A: `dense:bge` (hnsw), run `97adcf64-33be-42dd-a637-c3b0561df215`
- B: `hybrid_rerank` (hnsw, rerank top 10), run `f86a0e8f-d73a-46a4-8eba-f4b3d4f21188`
- subset `dev2000/sample500`, 500 paired questions; code A `dad878c6f05f`, B `dad878c6f05f`
- exact two-sided sign test on untied pairs; 'b_better' = B > A

## overall

| metric | n | B better | A better | ties | mean A | mean B | p (sign test) |
|---|---|---|---|---|---|---|---|
| hit@1 | 500 | 30 | 20 | 450 | 0.8960 | 0.9160 | 0.2 |
| both_hit@2 | 500 | 57 | 42 | 401 | 0.4480 | 0.4780 | 0.16 |
| both_hit@5 | 500 | 22 | 60 | 418 | 0.6420 | 0.5660 | 3.2e-05 |
| both_hit@10 | 500 | 9 | 78 | 413 | 0.7140 | 0.5760 | 7.5e-15 |
| recall@10 | 500 | 10 | 85 | 405 | 0.8490 | 0.7680 | 5.8e-16 |
| mrr | 500 | 36 | 30 | 434 | 0.9289 | 0.9384 | 0.54 |
| ndcg@10 | 500 | 92 | 110 | 298 | 0.8196 | 0.7913 | 0.23 |

## bridge

| metric | n | B better | A better | ties | mean A | mean B | p (sign test) |
|---|---|---|---|---|---|---|---|
| hit@1 | 400 | 27 | 18 | 355 | 0.8775 | 0.9000 | 0.23 |
| both_hit@2 | 400 | 52 | 32 | 316 | 0.3450 | 0.3950 | 0.038 |
| both_hit@5 | 400 | 22 | 48 | 330 | 0.5625 | 0.4975 | 0.0025 |
| both_hit@10 | 400 | 9 | 65 | 326 | 0.6500 | 0.5100 | 1.4e-11 |
| recall@10 | 400 | 10 | 72 | 318 | 0.8150 | 0.7325 | 1e-12 |
| mrr | 400 | 33 | 28 | 339 | 0.9153 | 0.9276 | 0.61 |
| ndcg@10 | 400 | 85 | 97 | 218 | 0.7819 | 0.7582 | 0.41 |

## comparison

| metric | n | B better | A better | ties | mean A | mean B | p (sign test) |
|---|---|---|---|---|---|---|---|
| hit@1 | 100 | 3 | 2 | 95 | 0.9700 | 0.9800 | 1 |
| both_hit@2 | 100 | 5 | 10 | 85 | 0.8600 | 0.8100 | 0.3 |
| both_hit@5 | 100 | 0 | 12 | 88 | 0.9600 | 0.8400 | 0.00049 |
| both_hit@10 | 100 | 0 | 13 | 87 | 0.9700 | 0.8400 | 0.00024 |
| recall@10 | 100 | 0 | 13 | 87 | 0.9850 | 0.9100 | 0.00024 |
| mrr | 100 | 3 | 2 | 95 | 0.9833 | 0.9815 | 1 |
| ndcg@10 | 100 | 7 | 13 | 80 | 0.9705 | 0.9234 | 0.26 |
