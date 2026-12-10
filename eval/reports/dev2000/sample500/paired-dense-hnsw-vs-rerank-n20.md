# Paired comparison, per question

- A: `dense:bge` (hnsw), run `97adcf64-33be-42dd-a637-c3b0561df215`
- B: `hybrid_rerank` (hnsw, rerank top 20), run `6fe051ee-8420-4298-9825-d0a2037ab764`
- subset `dev2000/sample500`, 500 paired questions; code A `dad878c6f05f`, B `dad878c6f05f`
- exact two-sided sign test on untied pairs; 'b_better' = B > A

## overall

| metric | n | B better | A better | ties | mean A | mean B | p (sign test) |
|---|---|---|---|---|---|---|---|
| hit@1 | 500 | 33 | 12 | 455 | 0.8960 | 0.9380 | 0.0025 |
| both_hit@2 | 500 | 80 | 20 | 400 | 0.4480 | 0.5680 | 1.1e-09 |
| both_hit@5 | 500 | 39 | 7 | 454 | 0.6420 | 0.7060 | 1.8e-06 |
| both_hit@10 | 500 | 14 | 8 | 478 | 0.7140 | 0.7260 | 0.29 |
| recall@10 | 500 | 15 | 8 | 477 | 0.8490 | 0.8560 | 0.21 |
| mrr | 500 | 40 | 16 | 444 | 0.9289 | 0.9594 | 0.0018 |
| ndcg@10 | 500 | 131 | 47 | 322 | 0.8196 | 0.8565 | 2.3e-10 |

## bridge

| metric | n | B better | A better | ties | mean A | mean B | p (sign test) |
|---|---|---|---|---|---|---|---|
| hit@1 | 400 | 30 | 12 | 358 | 0.8775 | 0.9225 | 0.0079 |
| both_hit@2 | 400 | 69 | 19 | 312 | 0.3450 | 0.4700 | 7.8e-08 |
| both_hit@5 | 400 | 36 | 7 | 357 | 0.5625 | 0.6350 | 9e-06 |
| both_hit@10 | 400 | 12 | 8 | 380 | 0.6500 | 0.6600 | 0.5 |
| recall@10 | 400 | 13 | 8 | 379 | 0.8150 | 0.8213 | 0.38 |
| mrr | 400 | 37 | 16 | 347 | 0.9153 | 0.9493 | 0.0055 |
| ndcg@10 | 400 | 119 | 46 | 235 | 0.7819 | 0.8221 | 1.2e-08 |

## comparison

| metric | n | B better | A better | ties | mean A | mean B | p (sign test) |
|---|---|---|---|---|---|---|---|
| hit@1 | 100 | 3 | 0 | 97 | 0.9700 | 1.0000 | 0.25 |
| both_hit@2 | 100 | 11 | 1 | 88 | 0.8600 | 0.9600 | 0.0063 |
| both_hit@5 | 100 | 3 | 0 | 97 | 0.9600 | 0.9900 | 0.25 |
| both_hit@10 | 100 | 2 | 0 | 98 | 0.9700 | 0.9900 | 0.5 |
| recall@10 | 100 | 2 | 0 | 98 | 0.9850 | 0.9950 | 0.5 |
| mrr | 100 | 3 | 0 | 97 | 0.9833 | 1.0000 | 0.25 |
| ndcg@10 | 100 | 12 | 1 | 87 | 0.9705 | 0.9937 | 0.0034 |
