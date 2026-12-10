# Paired comparison, per question

- A: `hybrid` (hnsw), run `fe82c325-3ddb-4c3f-bcb8-f302b527bbd6`
- B: `hybrid_rerank` (hnsw, rerank top 20), run `6fe051ee-8420-4298-9825-d0a2037ab764`
- subset `dev2000/sample500`, 500 paired questions; code A `dad878c6f05f`, B `dad878c6f05f`
- exact two-sided sign test on untied pairs; 'b_better' = B > A

## overall

| metric | n | B better | A better | ties | mean A | mean B | p (sign test) |
|---|---|---|---|---|---|---|---|
| hit@1 | 500 | 192 | 5 | 303 | 0.5640 | 0.9380 | 2.4e-50 |
| both_hit@2 | 500 | 229 | 7 | 264 | 0.1240 | 0.5680 | 1.4e-58 |
| both_hit@5 | 500 | 188 | 2 | 310 | 0.3340 | 0.7060 | 2.3e-53 |
| both_hit@10 | 500 | 76 | 1 | 423 | 0.5760 | 0.7260 | 1e-21 |
| recall@10 | 500 | 84 | 1 | 415 | 0.7680 | 0.8560 | 4.4e-24 |
| mrr | 500 | 205 | 5 | 290 | 0.7007 | 0.9594 | 4e-54 |
| ndcg@10 | 500 | 363 | 13 | 124 | 0.6214 | 0.8565 | 5.3e-90 |

## bridge

| metric | n | B better | A better | ties | mean A | mean B | p (sign test) |
|---|---|---|---|---|---|---|---|
| hit@1 | 400 | 154 | 5 | 241 | 0.5500 | 0.9225 | 2.2e-39 |
| both_hit@2 | 400 | 153 | 7 | 240 | 0.1050 | 0.4700 | 6.7e-37 |
| both_hit@5 | 400 | 146 | 2 | 252 | 0.2750 | 0.6350 | 6.2e-41 |
| both_hit@10 | 400 | 61 | 1 | 338 | 0.5100 | 0.6600 | 2.7e-17 |
| recall@10 | 400 | 69 | 1 | 330 | 0.7325 | 0.8213 | 1.2e-19 |
| mrr | 400 | 167 | 5 | 228 | 0.6884 | 0.9493 | 4.1e-43 |
| ndcg@10 | 400 | 284 | 13 | 103 | 0.5950 | 0.8221 | 1.4e-67 |

## comparison

| metric | n | B better | A better | ties | mean A | mean B | p (sign test) |
|---|---|---|---|---|---|---|---|
| hit@1 | 100 | 38 | 0 | 62 | 0.6200 | 1.0000 | 7.3e-12 |
| both_hit@2 | 100 | 76 | 0 | 24 | 0.2000 | 0.9600 | 2.6e-23 |
| both_hit@5 | 100 | 42 | 0 | 58 | 0.5700 | 0.9900 | 4.5e-13 |
| both_hit@10 | 100 | 15 | 0 | 85 | 0.8400 | 0.9900 | 6.1e-05 |
| recall@10 | 100 | 15 | 0 | 85 | 0.9100 | 0.9950 | 6.1e-05 |
| mrr | 100 | 38 | 0 | 62 | 0.7500 | 1.0000 | 7.3e-12 |
| ndcg@10 | 100 | 79 | 0 | 21 | 0.7272 | 0.9937 | 3.3e-24 |
