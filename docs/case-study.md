# RAG Evaluation Lab: which search method finds both facts?

A live lab that measures how well search methods find the two facts a question needs, on 7,405 questions,
and answers with cited sources. All of it runs on open models, on one 4-core server.

## The problem

Many AI assistants search documents first and then let a model write the answer. If the search misses a
fact, the model cannot use it. Questions that combine two documents are the hardest, and teams often pick a
search method because it is popular, without measuring it.

## What I built

A site with three parts. **Search** shows at which rank each method finds the needed passages. **Ask** streams
a short answer with citations. The **Eval lab** compares stored runs and lists the questions each one missed.

![Eval lab results on the full set](img/eval-lab.png)

## Architecture

```mermaid
flowchart LR
  browser(["Browser"]) -->|HTTPS| web
  subgraph edge["edge network"]
    web["web: Next.js 16<br/>UI, allowlisted /api proxy, nonce CSP"]
  end
  subgraph backend["backend network"]
    api["api: NestJS 11<br/>validation, limits, one generation at a time"]
    ml["ml: FastAPI<br/>bge-small on ONNX Runtime"]
    llm["llm: llama.cpp<br/>granite-4.0-micro, 3B, Q4"]
    db[("Postgres 17 + pgvector<br/>text index, HNSW, stored runs")]
  end
  offline["ml-cli on the dev machine<br/>embeds, evaluates, exports a bundle"]
  web --> api
  api -->|retrieve| ml
  api -->|"prompt, streamed tokens"| llm
  api -->|read-only| db
  ml -->|read-only| db
  offline -.->|"checksummed data release"| db
```

Search lives in one Python service, so the evaluation tests the code visitors use. Heavy work stays on my own
machine: it embeds, evaluates, and exports a checksummed bundle. The server loads each bundle into a new schema
and then switches, so a bad release can be rolled back. Only the web service is public.

## Stack

- **Web and API:** Next.js, NestJS, TypeScript
- **Search and evaluation:** Python, FastAPI, PostgreSQL with pgvector (one database for everything), ONNX
  Runtime (no PyTorch on the server)
- **Models:** bge-small for search, granite-4.0-micro on llama.cpp for answers
- **Delivery:** Docker, GitHub Actions, images pinned by digest, Coolify

## Hard problems

**Hybrid search made results worse.** Combining keyword and meaning is common advice. On 2,000 questions it found
both passages 58.2% of the time, against 73.1% for meaning alone. The fusion trusts both lists equally, and the
keyword list was mostly wrong. I kept meaning-only as the default. I did not tune the weights on the questions I
was scoring, because that would have been fitting the test.

**My "exact" search was not exact.** A reference query returned 40 rows instead of 50. Postgres had answered it
with the approximate index. Later the opposite happened: approximate runs sometimes skipped the index, depending on
when table statistics were refreshed. Now each mode forces its access path, and tests check the query plan.

**The first question after a restart was slow.** I suspected the embedding model. Measuring showed it took about
10 ms, while the search index was still being read from disk: about 0.5 s for the first search. The service now
runs a few searches before it reports ready, and the first visitor's search took about 6 ms.

## Results

Both needed passages in the top 10:

| Method | 2,000 questions | 7,405 questions |
|---|---|---|
| Meaning, exact | 73.8% | 67.6% |
| Meaning, fast index | 73.1% | 66.0% |
| Hybrid | 58.2% | 53.6% |
| Keyword | 9.8% | 4.1% |

- The larger set has 3.4 times more passages. Every score dropped, and the order stayed the same.
- On the larger set the index was about 20 times faster than exact search, for 1.6 points.
- Answers matched the reference exactly for 41.5% of 200 questions, measured on my machine.
- On the live server, a search by meaning takes 51 ms and an answer starts after 8.1 seconds (medians).
- Over 2,400 automated tests run on every push. There are no API or model fees.

## What I would do next

Questions where one fact leads to the next are the weak spot: 58.6% on the larger set, against 95.4% for
comparisons. I would use the first passage found to search again, and keep that only if the numbers improve. The
live demo searches the smaller set, and the model is small enough to be wrong.

## Links

- Live demo: <https://rag-eval-lab.hamzabuilds.dev>
- Code: <https://github.com/HamzaRezgui-dev/rag-eval-lab>
