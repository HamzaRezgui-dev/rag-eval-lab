# Paired comparison, per question

- A: `dense:bge` (hnsw), run `97adcf64-33be-42dd-a637-c3b0561df215`
- B: `hybrid` (hnsw), run `fe82c325-3ddb-4c3f-bcb8-f302b527bbd6`
- subset `dev2000/sample500`, 500 paired questions; code A `dad878c6f05f`, B `dad878c6f05f`
- exact two-sided sign test on untied pairs; 'b_better' = B > A

## overall

| metric | n | B better | A better | ties | mean A | mean B | p (sign test) |
|---|---|---|---|---|---|---|---|
| hit@1 | 500 | 10 | 176 | 314 | 0.8960 | 0.5640 | 2.3e-40 |
| both_hit@2 | 500 | 12 | 174 | 314 | 0.4480 | 0.1240 | 5.5e-38 |
| both_hit@5 | 500 | 12 | 166 | 322 | 0.6420 | 0.3340 | 8.1e-36 |
| both_hit@10 | 500 | 9 | 78 | 413 | 0.7140 | 0.5760 | 7.5e-15 |
| recall@10 | 500 | 10 | 85 | 405 | 0.8490 | 0.7680 | 5.8e-16 |
| mrr | 500 | 17 | 200 | 283 | 0.9289 | 0.7007 | 8e-41 |
| ndcg@10 | 500 | 40 | 343 | 117 | 0.8196 | 0.6214 | 3.6e-61 |

## bridge

| metric | n | B better | A better | ties | mean A | mean B | p (sign test) |
|---|---|---|---|---|---|---|---|
| hit@1 | 400 | 9 | 140 | 251 | 0.8775 | 0.5500 | 2.3e-31 |
| both_hit@2 | 400 | 10 | 106 | 284 | 0.3450 | 0.1050 | 2.2e-21 |
| both_hit@5 | 400 | 12 | 127 | 261 | 0.5625 | 0.2750 | 2.1e-25 |
| both_hit@10 | 400 | 9 | 65 | 326 | 0.6500 | 0.5100 | 1.4e-11 |
| recall@10 | 400 | 10 | 72 | 318 | 0.8150 | 0.7325 | 1e-12 |
| mrr | 400 | 15 | 163 | 222 | 0.9153 | 0.6884 | 1.4e-32 |
| ndcg@10 | 400 | 38 | 265 | 97 | 0.7819 | 0.5950 | 4.8e-43 |

## comparison

| metric | n | B better | A better | ties | mean A | mean B | p (sign test) |
|---|---|---|---|---|---|---|---|
| hit@1 | 100 | 1 | 36 | 63 | 0.9700 | 0.6200 | 5.5e-10 |
| both_hit@2 | 100 | 2 | 68 | 30 | 0.8600 | 0.2000 | 4.2e-18 |
| both_hit@5 | 100 | 0 | 39 | 61 | 0.9600 | 0.5700 | 3.6e-12 |
| both_hit@10 | 100 | 0 | 13 | 87 | 0.9700 | 0.8400 | 0.00024 |
| recall@10 | 100 | 0 | 13 | 87 | 0.9850 | 0.9100 | 0.00024 |
| mrr | 100 | 2 | 37 | 61 | 0.9833 | 0.7500 | 2.8e-09 |
| ndcg@10 | 100 | 2 | 78 | 20 | 0.9705 | 0.7272 | 5.4e-21 |
