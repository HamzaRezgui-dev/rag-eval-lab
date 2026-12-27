# Evaluation in detail

How the numbers in the [README](../README.md) were made, how to reproduce them, and what they do not
say. All of them were measured on the dev machine (AMD Ryzen 7 7700, 16 threads), except where noted.

both_hit@k is the share of questions with both gold paragraphs in the top k.

## 1. Dense retrieval and measured runs (M2)

First results on `dev2000` (2,000 questions: 1,598 bridge, 402 comparison; a pool of
19,327 deduplicated paragraphs), from stored runs at code version `47c064b`, re-run at `ca838b9` in a fresh database
(FTS and exact rows identical; HNSW rows move a little with each index build, within the
per-group tolerance below), dev machine
(AMD Ryzen 7 7700, 16 threads). Full tables: [`eval/reports/dev2000/summary.md`](../eval/reports/dev2000/summary.md).

| config (overall) | recall@5 | recall@10 | hit@5 | both_hit@5 | both_hit@10 | MRR@100 | nDCG@10 |
|---|---|---|---|---|---|---|---|
| fts (Postgres FTS, OR query) | 0.180 | 0.282 | 0.316 | 0.044 | 0.098 | 0.213 | 0.181 |
| dense:bge, exact | 0.810 | 0.863 | 0.974 | 0.647 | 0.738 | 0.925 | 0.823 |
| dense:bge, HNSW ef_search 200 | 0.806 | 0.858 | 0.971 | 0.641 | 0.731 | 0.921 | 0.819 |
| dense:granite, exact (offline only) | 0.808 | 0.874 | 0.979 | 0.637 | 0.756 | 0.927 | 0.825 |

The interesting column is both_hit: a multi-hop answer needs both gold paragraphs. Dense
retrieval finds at least one gold paragraph in the top 5 for 97% of questions but both
for only 65%, and the gap is all in bridge questions (both_hit@5 bridge 0.561, comparison
0.985 for bge): the second hop is usually not similar to the question. That is the M6
problem. Postgres FTS is much weaker here than on the 992-paragraph `ci` subset
(hit@10 0.47 vs 0.89): with no IDF, a 20x larger pool drowns rare names in common words.

How every number is kept honest:
- Metrics are computed twice, by an own module and by ranx; every run fails if they differ
  by more than 1e-9 (all twelve dev2000 runs: max difference 0.0). A recorded run is
  replayed in CI.
- Each run stores config hash, code version, model revisions (commit SHAs and file
  sha256), host, corpus size and hash, embeddings hashes and a run key. Re-running a
  config gave identical metrics for every config. A rebuilt HNSW index is a new run key
  (the graph is random per build) and is checked per question group: a metric may move
  by at most max(3 questions, 1% of the group), 0.01 on dev2000. Observed: bge at most
  0.0012, granite at most 0.0050 (2 of 402 comparison questions, a 2x margin). Re-embedding into a fresh
  database reproduced the embeddings hashes bit for bit.
- bge runs on ONNX Runtime fp32 from the same file ml-serve will load; a CI test checks
  it against sentence-transformers (min cosine 0.99999988 on fixture texts).

### Run it

```sh
# one-time downloads into the `models` volume, each checked against a pinned commit SHA
# and sha256 (no DB credentials here). `fetch` alone (= --what all) is about 1.45 GB: dataset
# Parquet 27 MB, bge 268 MB, granite 99 MB, generator tokenizer 7 MB, since M3 the
# reranker 602 MB and since M4 HHEM 439 MB plus flan-t5-base's config and tokenizer 3 MB.
# Serving only needs `--what bge`; the batch path below needs no reranker and no HHEM.
docker compose --profile tools run --rm fetch --what dataset bge granite gen-tokenizer
export CODE_VERSION=$(git describe --always --dirty --abbrev=40) CLI_UID=$(id -u) CLI_GID=$(id -g)
docker compose --profile tools build ml-cli
docker compose --profile tools run --rm --no-deps ml-cli ingest --subset dev2000
docker compose --profile tools run --rm --no-deps ml-cli embed --embedder bge --subset dev2000
docker compose --profile tools run --rm --no-deps ml-cli embed --embedder granite --subset dev2000
docker compose --profile tools run --rm --no-deps ml-cli eval ann --embedder bge --subset dev2000
for c in fts dense-bge-exact dense-bge-hnsw dense-granite-exact dense-granite-hnsw; do
  docker compose --profile tools run --rm --no-deps ml-cli eval retrieval --config $c --subset dev2000
done
docker compose --profile tools run --rm --no-deps ml-cli eval summary --subset dev2000
```

Reports land in `eval/reports/<subset>/` (raw JSON of every step of the 2026-12-06 run
included). Times on the dev machine: ingest 15 s, bge embedding 6 min, granite 11 min,
one eval run 30 s (HNSW) to 4.5 min (FTS); see `docs/lessons.md` for the spread.
`ml-cli` is a 3.1 GB torch image for the dev machine and CI only; it is never deployed.

## 2. Hybrid, a reranker and a CI gate (M3)

- **ml-serve** loads the pinned bge ONNX model (the same file as the eval) and serves
  `dense` (HNSW, ef_search 200) and `hybrid` (RRF k 60 over the FTS and dense top 50).
  Their parameters are read from the evaluated config files, so the live ranking is the
  measured one. It serves an explicitly chosen corpus (`SERVE_SUBSET`) and is not ready
  until the model, the database and the corpus are.
  Measured with a 512 MB limit, no swap, one core: peak RSS 297 MiB; the container's
  cgroup peak of 474 MiB includes about 209 MiB of reclaimable page cache (the model file
  read for its sha256 check; anon memory 247 MiB); 0 OOM kills under burst load; dense p50 18 ms per query (embedding 12.5 ms), fts 100 ms, hybrid 120 ms
  ([`serve-memory.json`](../eval/reports/dev2000/serve-memory.json)).
- **Hybrid is worse than dense here.** On all of dev2000, RRF over Postgres FTS and
  dense:bge gives both_hit@10 0.581 vs 0.731 for dense alone, MRR 0.682 vs 0.921: the
  lexical side is too weak (MRR 0.21) for equal-weight fusion (ADR-009 amendment). The
  recommended default live config is `dense`.
- **A cross-encoder reranker** (granite-embedding-reranker-english-r2, offline only) on the
  fused top 20 beats dense alone on a fixed 500-question dev2000 sample: both_hit@5 0.706
  vs 0.642, MRR 0.959 vs 0.929 (39 questions better, 7 worse at both_hit@5, sign test
  p = 1.8e-6). At k = 10 it is level (0.726 vs 0.714; 14 better, 8 worse, p = 0.29). It
  costs 4 to 5 s per question on 16 threads of the dev machine, so it is never live
  (ADR-027, ADR-039; [`sample500/summary.md`](../eval/reports/dev2000/sample500/summary.md),
  per-question counts from `ml eval compare-runs` in
  [`paired-dense-hnsw-vs-rerank-n20.json`](../eval/reports/dev2000/sample500/paired-dense-hnsw-vs-rerank-n20.json)).
- **CI regression gate**: `ml eval gate` ingests the committed `ci` fixture, runs fts,
  dense:bge and hybrid with exact search and fails if a gated metric drops by more than
  one question's worth in any question group (ADR-038). Deliberately dropping the title
  prefix or the bge query instruction makes it fail; the restored code passes
  ([`eval/reports/ci/`](../eval/reports/ci/)). Both regressions fail by a small margin on
  this small subset (lessons.md).

```sh
# the bge files must be in the models volume for dense/hybrid
docker compose --profile tools run --rm fetch --what bge
# regression gate on the ci fixture (fresh database)
docker compose --profile tools run --rm --no-deps ml-cli eval gate --baseline /app/eval/baselines/ci.json
# rerank sweep on the fixed 500-question sample (reranker files, 602 MB: fetch --what reranker)
docker compose --profile tools run --rm --no-deps ml-cli eval retrieval --config hybrid-rerank-n20 --subset dev2000 --sample 500
```

## 3. Answer quality on gen200 (M4)

Measured on the dev machine (AMD Ryzen 7 7700) with the llm under the VPS limits
(cpuset 1-3, `-t 3`, 3 GB, no swap), through the demo's own pipeline (`/internal/answer`:
same retrieval, prompt, token budget, JSON schema and generation slot as `/api/ask`).
gen200 = 200 dev2000 questions (160 bridge, 40 comparison), chosen by a fixed seed with
the same stratified rule as the subsets (`eval/samples/gen200.txt`). Retrieval: live
`dense` (bge, HNSW). Full tables: [`gen200/summary.md`](../eval/reports/dev2000/gen200/summary.md).

| run | n | EM | F1 | HHEM | citation precision | citation recall | gold in prompt | valid output | TTFT p50 |
|---|---|---|---|---|---|---|---|---|---|
| k_gen 3 | 200 | 0.415 | 0.532 | 0.679 | 0.861 | 0.547 | 0.775 | 200 / 200 | 4.7 s |
| k_gen 5 | 100 | 0.430 | 0.547 | 0.678 | 0.844 | 0.575 | 0.815 | 100 / 100 | 8.4 s |

- **k_gen 5 is not worth it.** It ran on a fixed 100-question subset of gen200 (a
  measured scope cut: the probe showed about 10 s per ask). On those same 100 questions it
  puts more gold paragraphs in the prompt (10 better, 0 worse, sign test p 0.002) but EM
  (0.450 vs 0.430) and F1 (0.538 vs 0.547) do not move beyond noise, and the first token
  takes almost twice as long. The default stays k_gen 3 (ADR-026).
- **The ceiling is retrieval.** Citation recall 0.547 against 0.775 of gold paragraphs in
  the prompt at all; bridge questions EM 0.362 vs 0.625 for comparison.
- **HHEM is a weak signal on short answers**: mean 0.698 for exact-match answers vs 0.664
  for wrong ones. It measures support by the cited passages, not correctness. It runs
  through our own loader with no remote code, checked against the upstream path to
  1.2e-7 (ADR-043).
- **Relevance gate** for free-text asks (ADR-044): dense 0.60 and fts 0.58, the lowest
  gen200 top-1 score rounded down, plus one step of slack. It stops 29 of 40 committed
  off-topic asks on dense, gates 4 of the 1,800 other dev2000 questions typed as free text,
  and gates none of the 200 gen200 questions. It is off for hybrid, whose rank-only RRF
  score stops none of them.

```sh
# dev2000 served (SERVE_SUBSET=dev2000, ingested and embedded), HHEM files fetched:
docker compose --profile tools run --rm fetch --what hhem flan-t5-base
export INTERNAL_TOKEN=$(openssl rand -hex 24)   # throwaway; enables /internal/answer
C="docker compose -f docker-compose.yml -f docker-compose.eval.yml"
$C --profile gen up -d --wait
$C --profile tools run --rm --no-deps ml-cli eval generation --subset dev2000 --config dense --k 3
$C --profile tools run --rm --no-deps ml-cli eval generation --subset dev2000 --config dense --k 5 --sample 100
$C --profile tools run --rm --no-deps ml-cli eval relevance --subset dev2000
$C --profile tools run --rm --no-deps ml-cli eval gen-summary --subset dev2000
```

`docker-compose.eval.yml` is the only place that turns on the api's internal route; the
main compose file never passes it (ADR-041). The generate phase appends each answer to
`raw-*.jsonl` and resumes after an interruption; `--phase score` re-scores without the llm.

## 4. How Ask behaves (M4)

![Ask: a dataset question answered with two cited passages and llama.cpp timings](../e2e/screenshots/ask-answer.png)

The Ask tab (`/ask`) sends a free-text question or a picked HotpotQA question to
`POST /api/ask` and renders its server-sent events as they arrive: the retrieved
passages first, then a queue position if the single generation slot is busy, then the
answer token by token.

- **Citations** link to the passages in the list below the answer (they are focused and
  highlighted on click). Only ids of passages that were actually in the prompt become
  links; anything else shows as "unknown passage".
- **No answer is better than an unsupported one.** An answer without valid citations
  is shown as "Not supported by the shown passages", not as an answer; a free-text
  question below the relevance gate (ADR-044) gets "No confident answer" with the
  passages and no generation ([screenshot](../e2e/screenshots/ask-low-relevance.png)).
- **Timings** come from the done event: prompt and generation tokens, time and tok/s are
  llama.cpp's own `timings` for the request; time to first token is the api's clock;
  retrieval is ml-serve's. A stage that did not run is left out, never shown as 0.
- **Every failure has its own plain wording**: one ask at a time per visitor (429
  `ask_in_progress`), rate and daily limits, the daily budget, Ask not enabled (503
  `ask_disabled`, e.g. no `LLM_API_KEY`), retrieval down, timeouts, a cut-off or
  invalid model output. The UI never shows the api's message or model text in an error.
- **When the daily generation budget is used up**, a dataset question from the gen200
  eval run (asked with dense, k 3) shows the answer the same model gave it in that
  stored run, labeled "Stored answer", next to the passages retrieved now. This only
  happens when retrieval returns exactly the passages the answer was generated from;
  nothing is generated (ADR-048). Free text gets the "budget used up" text.
- **Cancel** aborts the fetch; the web proxy forwards the disconnect and the api frees
  the llama-server slot.
- **Text only.** Model output and passages render as React text nodes (`white-space:
  pre-wrap`): no HTML, no markdown, no autolinked URLs. Unit tests feed `<script>`,
  `<img onerror>`, `javascript:` links, markdown and HTML entities through the answer,
  the gold answer, passage titles and passage text and check they come out as literal
  text.
- **Prompt injection succeeds sometimes.** The page says so: answers come from a small
  local model, can be wrong, and a crafted question can steer what it says, in up to 200
  characters shown only to the person who asked (threat model section 6.3).

## 5. The full validation split (2026-12-27)

7,405 questions (5,918 bridge, 1,487 comparison) over 66,581 paragraphs, 3.4 times the dev2000 pool,
code `01fc093`, same machine. Full tables: [`eval/reports/full/summary.md`](../eval/reports/full/summary.md).

| config (overall) | recall@10 | hit@10 | both_hit@5 | both_hit@10 | MRR@100 | p50 ms |
|---|---|---|---|---|---|---|
| fts | 0.172 | 0.303 | 0.016 | 0.041 | 0.135 | 352 |
| dense:bge, exact | 0.827 | 0.977 | 0.586 | 0.676 | 0.909 | 99 |
| dense:bge, HNSW ef_search 200 | 0.813 | 0.967 | 0.572 | 0.660 | 0.899 | 5 |
| hybrid (RRF) | 0.740 | 0.943 | 0.310 | 0.536 | 0.626 | 366 |

The order is the same as on dev2000 and every score is lower. HNSW loses 0.016 to exact search
(0.007 on dev2000): ef_search 200 was chosen on the smaller pool. Times leave out embedding the question.
