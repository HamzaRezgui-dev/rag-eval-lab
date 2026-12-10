# Paired comparison, per question

- A: `dense:bge` (exact), run `097d18fa-73f6-4bb6-b158-7b86831ce845`
- B: `hybrid_rerank` (hnsw, rerank top 20), run `6fe051ee-8420-4298-9825-d0a2037ab764`
- subset `dev2000/sample500`, 500 paired questions; code A `dad878c6f05f`, B `dad878c6f05f`
- exact two-sided sign test on untied pairs; 'b_better' = B > A

## overall

| metric | n | B better | A better | ties | mean A | mean B | p (sign test) |
|---|---|---|---|---|---|---|---|
| hit@1 | 500 | 32 | 14 | 454 | 0.9020 | 0.9380 | 0.011 |
| both_hit@2 | 500 | 79 | 21 | 400 | 0.4520 | 0.5680 | 4.3e-09 |
| both_hit@5 | 500 | 38 | 8 | 454 | 0.6460 | 0.7060 | 9.2e-06 |
| both_hit@10 | 500 | 13 | 10 | 477 | 0.7200 | 0.7260 | 0.68 |
| recall@10 | 500 | 13 | 12 | 475 | 0.8550 | 0.8560 | 1 |
| mrr | 500 | 39 | 18 | 443 | 0.9349 | 0.9594 | 0.0075 |
| ndcg@10 | 500 | 129 | 51 | 320 | 0.8252 | 0.8565 | 5.5e-09 |

## bridge

| metric | n | B better | A better | ties | mean A | mean B | p (sign test) |
|---|---|---|---|---|---|---|---|
| hit@1 | 400 | 29 | 14 | 357 | 0.8850 | 0.9225 | 0.032 |
| both_hit@2 | 400 | 69 | 19 | 312 | 0.3450 | 0.4700 | 7.8e-08 |
| both_hit@5 | 400 | 36 | 7 | 357 | 0.5625 | 0.6350 | 9e-06 |
| both_hit@10 | 400 | 12 | 9 | 379 | 0.6525 | 0.6600 | 0.66 |
| recall@10 | 400 | 12 | 11 | 377 | 0.8200 | 0.8213 | 1 |
| mrr | 400 | 36 | 18 | 346 | 0.9228 | 0.9493 | 0.02 |
| ndcg@10 | 400 | 118 | 49 | 233 | 0.7870 | 0.8221 | 9.5e-08 |

## comparison

| metric | n | B better | A better | ties | mean A | mean B | p (sign test) |
|---|---|---|---|---|---|---|---|
| hit@1 | 100 | 3 | 0 | 97 | 0.9700 | 1.0000 | 0.25 |
| both_hit@2 | 100 | 10 | 2 | 88 | 0.8800 | 0.9600 | 0.039 |
| both_hit@5 | 100 | 2 | 1 | 97 | 0.9800 | 0.9900 | 1 |
| both_hit@10 | 100 | 1 | 1 | 98 | 0.9900 | 0.9900 | 1 |
| recall@10 | 100 | 1 | 1 | 98 | 0.9950 | 0.9950 | 1 |
| mrr | 100 | 3 | 0 | 97 | 0.9833 | 1.0000 | 0.25 |
| ndcg@10 | 100 | 11 | 2 | 87 | 0.9783 | 0.9937 | 0.022 |
