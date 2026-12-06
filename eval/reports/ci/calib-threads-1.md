# Retrieval gate on `ci`: PASS

- code_version: `dba97144b69c0f17cac7557ffe8194a337b776c8`; host: `{'label': 'dev machine', 'cpu_model': 'AMD Ryzen 7 7700 8-Core Processor', 'logical_cpus': 16}`
- rule: fail if current < baseline - max(0.01, 1 / n) per group
- regressions: 0; improved beyond tolerance: 0; problems: 0

| config | group | metric | baseline | current | delta | tolerance | status |
|---|---|---|---|---|---|---|---|
| dense-bge-exact | overall | both_hit@5 | 0.7600 | 0.7600 | +0.0000 | 0.0100 | ok |
| dense-bge-exact | overall | recall@10 | 0.9400 | 0.9400 | +0.0000 | 0.0100 | ok |
| dense-bge-exact | overall | mrr | 0.9558 | 0.9558 | +0.0000 | 0.0100 | ok |
| dense-bge-exact | overall | ndcg@10 | 0.8827 | 0.8827 | +0.0000 | 0.0100 | ok |
| dense-bge-exact | bridge | both_hit@5 | 0.7000 | 0.7000 | +0.0000 | 0.0125 | ok |
| dense-bge-exact | bridge | recall@10 | 0.9250 | 0.9250 | +0.0000 | 0.0125 | ok |
| dense-bge-exact | bridge | mrr | 0.9448 | 0.9448 | +0.0000 | 0.0125 | ok |
| dense-bge-exact | bridge | ndcg@10 | 0.8534 | 0.8534 | +0.0000 | 0.0125 | ok |
| dense-bge-exact | comparison | both_hit@5 | 1.0000 | 1.0000 | +0.0000 | 0.0500 | ok |
| dense-bge-exact | comparison | recall@10 | 1.0000 | 1.0000 | +0.0000 | 0.0500 | ok |
| dense-bge-exact | comparison | mrr | 1.0000 | 1.0000 | +0.0000 | 0.0500 | ok |
| dense-bge-exact | comparison | ndcg@10 | 1.0000 | 1.0000 | +0.0000 | 0.0500 | ok |
| fts | overall | both_hit@5 | 0.2000 | 0.2000 | +0.0000 | 0.0100 | ok |
| fts | overall | recall@10 | 0.6600 | 0.6600 | +0.0000 | 0.0100 | ok |
| fts | overall | mrr | 0.5761 | 0.5761 | +0.0000 | 0.0100 | ok |
| fts | overall | ndcg@10 | 0.5071 | 0.5071 | +0.0000 | 0.0100 | ok |
| fts | bridge | both_hit@5 | 0.2000 | 0.2000 | +0.0000 | 0.0125 | ok |
| fts | bridge | recall@10 | 0.6375 | 0.6375 | +0.0000 | 0.0125 | ok |
| fts | bridge | mrr | 0.5560 | 0.5560 | +0.0000 | 0.0125 | ok |
| fts | bridge | ndcg@10 | 0.4890 | 0.4890 | +0.0000 | 0.0125 | ok |
| fts | comparison | both_hit@5 | 0.2000 | 0.2000 | +0.0000 | 0.0500 | ok |
| fts | comparison | recall@10 | 0.7500 | 0.7500 | +0.0000 | 0.0500 | ok |
| fts | comparison | mrr | 0.6563 | 0.6563 | +0.0000 | 0.0500 | ok |
| fts | comparison | ndcg@10 | 0.5798 | 0.5798 | +0.0000 | 0.0500 | ok |
| hybrid-exact | overall | both_hit@5 | 0.5400 | 0.5400 | +0.0000 | 0.0100 | ok |
| hybrid-exact | overall | recall@10 | 0.9050 | 0.9050 | +0.0000 | 0.0100 | ok |
| hybrid-exact | overall | mrr | 0.7935 | 0.7935 | +0.0000 | 0.0100 | ok |
| hybrid-exact | overall | ndcg@10 | 0.7364 | 0.7364 | +0.0000 | 0.0100 | ok |
| hybrid-exact | bridge | both_hit@5 | 0.4375 | 0.4375 | +0.0000 | 0.0125 | ok |
| hybrid-exact | bridge | recall@10 | 0.8812 | 0.8812 | +0.0000 | 0.0125 | ok |
| hybrid-exact | bridge | mrr | 0.7602 | 0.7602 | +0.0000 | 0.0125 | ok |
| hybrid-exact | bridge | ndcg@10 | 0.6998 | 0.6998 | +0.0000 | 0.0125 | ok |
| hybrid-exact | comparison | both_hit@5 | 0.9500 | 0.9500 | +0.0000 | 0.0500 | ok |
| hybrid-exact | comparison | recall@10 | 1.0000 | 1.0000 | +0.0000 | 0.0500 | ok |
| hybrid-exact | comparison | mrr | 0.9267 | 0.9267 | +0.0000 | 0.0500 | ok |
| hybrid-exact | comparison | ndcg@10 | 0.8828 | 0.8828 | +0.0000 | 0.0500 | ok |
