"""`ml eval retrieval`: run one config on one subset, store eval_run + eval_result.

The eval imports the same retrieval functions the live service uses (ADR-001): FTS via
`fts_search` with the live OR query; dense via `dense_search` with the question vectors
stored at embed time (computed one by one, like a live query); hybrid via
`hybrid_search` (RRF over both); hybrid_rerank reorders the first top_n fused results
with the cross-encoder (ml-cli only, ADR-027).

A run is append-only: inserted as `running`, then `complete` (or `failed` with the
error in `notes`, also on Ctrl-C). Every run records config hash, code version, model
revisions, host, corpus size and hash, embeddings hashes and a run_key.

Reproducibility, two separate checks:
- same run_key: same corpus, vectors, config, code and, for HNSW, the same index build
  (`build_id` of the graph). Expected identical metrics; the report says "same graph".
- HNSW runs that differ only in the index build ("rebuilt index"): pgvector draws graph
  levels at random, so a rebuild may move a few questions. Checked per question group
  with rebuild_tolerance(n): a metric may move by at most max(3 questions, 1% of the
  group) worth of change.
Every question of the corpus is evaluated, including one whose gold paragraphs were all
lost at ingest (it scores 0); outside the `ci` subset such a question fails the run.
"""

from __future__ import annotations

import hashlib
import json
import logging
import statistics
import time
import uuid
from dataclasses import dataclass, field
from typing import Any, Protocol

import numpy as np
from psycopg import Connection
from psycopg.types.json import Jsonb

from rag_eval_ml.adapters.hotpotqa import ADAPTER_NAME
from rag_eval_ml.embed import eval_query_text
from rag_eval_ml.embedders.base import as_array
from rag_eval_ml.embedders.registry import EmbedderSpec, document_text, get_spec
from rag_eval_ml.eval.config import RetrievalConfig
from rag_eval_ml.eval.metrics import Judged, aggregate, gold_rank_map, question_metrics
from rag_eval_ml.eval.ranx_check import TOLERANCE, cross_check, ranx_available
from rag_eval_ml.retrieval.dense import dense_search
from rag_eval_ml.retrieval.fts import fts_search, hits_for_ids
from rag_eval_ml.retrieval.fusion import rerank_order
from rag_eval_ml.retrieval.hybrid import HybridParams, hybrid_search
from rag_eval_ml.runinfo import code_version, db_versions, host_info

log = logging.getLogger("rag_eval_ml.eval")

CORPUS_SQL = """
SELECT id, corpus_hash, n_chunks, status, dataset_revision FROM corpus
WHERE name = %(name)s AND subset = %(subset)s
"""
QUESTIONS_SQL = """
SELECT q.id, q.external_id, q.text, q.qtype,
       coalesce(array_agg(g.chunk_id ORDER BY g.chunk_id) FILTER (WHERE g.chunk_id IS NOT NULL),
                ARRAY[]::bigint[])
FROM question q LEFT JOIN question_gold g ON g.question_id = q.id
WHERE q.corpus_id = %(corpus_id)s
GROUP BY q.id, q.external_id, q.text, q.qtype
ORDER BY q.id
"""
EMBEDDING_SET_SQL = """
SELECT id, status, embeddings_hash, question_embeddings_hash, index_params, n_vectors
FROM embedding_set WHERE corpus_id = %(corpus_id)s AND embedder_id = %(embedder_id)s
"""
SETS_PER_EMBEDDER_SQL = """
SELECT count(*) FROM embedding_set WHERE embedder_id = %(embedder_id)s
"""
QUESTION_VECTORS_SQL = """
SELECT qe.question_id, qe.embedding FROM question_embedding qe
JOIN question q ON q.id = qe.question_id
WHERE q.corpus_id = %(corpus_id)s AND qe.embedder_id = %(embedder_id)s
"""
INSERT_RUN_SQL = """
INSERT INTO eval_run (id, kind, config_name, config, config_hash, corpus_id, corpus_hash,
                      corpus_size, subset, n_questions, code_version, model_revisions, host,
                      embedding_set_ids, embeddings_hashes, search_mode, run_key,
                      live_available, status)
VALUES (%(id)s, 'retrieval', %(config_name)s, %(config)s, %(config_hash)s, %(corpus_id)s,
        %(corpus_hash)s, %(corpus_size)s, %(subset)s, %(n_questions)s, %(code_version)s,
        %(model_revisions)s, %(host)s, %(embedding_set_ids)s, %(embeddings_hashes)s,
        %(search_mode)s, %(run_key)s, %(live_available)s, 'running')
"""
COMPLETE_RUN_SQL = """
UPDATE eval_run SET status = 'complete', metrics = %(metrics)s, duration_ms = %(duration_ms)s
WHERE id = %(id)s
"""
FAIL_RUN_SQL = """
UPDATE eval_run SET status = 'failed', notes = %(notes)s, duration_ms = %(duration_ms)s
WHERE id = %(id)s
"""
SAME_KEY_SQL = """
SELECT id, metrics, created_at FROM eval_run
WHERE run_key = %(run_key)s AND status = 'complete' AND id <> %(id)s
ORDER BY created_at
"""
# Identity of the HNSW index actually on disk: a DROP + CREATE (any rebuild, through
# build_hnsw or not) gives a new oid and relfilenode, so the run_key changes with it.
INDEX_IDENTITY_SQL = """
SELECT c.oid::bigint, c.relfilenode::bigint
FROM pg_class c
WHERE c.oid = to_regclass('rag.' || embedding_index_name(%(embedder_id)s::text))
"""
REBUILT_SQL = """
SELECT id, metrics, created_at, embeddings_hashes FROM eval_run
WHERE config_hash = %(config_hash)s AND corpus_hash = %(corpus_hash)s
  AND code_version = %(code_version)s AND search_mode = 'hnsw' AND status = 'complete'
  AND run_key <> %(run_key)s
ORDER BY created_at
"""
COPY_RESULTS_SQL = """
COPY eval_result (run_id, question_id, ranked_chunk_ids, scores, gold_chunk_ids, gold_ranks,
                  metrics, timings) FROM STDIN
"""


# Rebuilt-index tolerance (review of M2, ADR-035): per question group of size n, a mean
# metric may differ by at most max(3, 1% of n) questions' worth of change. One question
# moves a per-question metric in [0, 1] by at most 1, so the mean by at most 1/n. A flat
# absolute value was too tight for the 402 comparison questions (one question = 0.0025).
REBUILD_MIN_QUESTIONS = 3
REBUILD_GROUP_FRACTION = 0.01
GROUPS = ("overall", "bridge", "comparison")


def rebuild_tolerance(n: int) -> float:
    if n <= 0:
        return 0.0
    return max(REBUILD_MIN_QUESTIONS, REBUILD_GROUP_FRACTION * n) / n


def rebuild_check(a: dict[str, Any], b: dict[str, Any]) -> dict[str, Any]:
    """Compare two runs' metrics group by group under rebuild_tolerance."""
    qa, qb = quality_metrics(a), quality_metrics(b)
    groups = {}
    for g in GROUPS:
        if g not in qa:
            continue
        n = int(a[g].get("n", 0))
        diffs = [
            abs(v - qb[g][k]) if qb.get(g, {}).get(k) is not None else float("inf")
            for k, v in qa[g].items()
        ]
        d = max(diffs, default=0.0)
        tol = rebuild_tolerance(n)
        groups[g] = {
            "n": n,
            "max_abs_diff": d,
            "tolerance": tol,
            "margin": (tol / d) if d > 0 else None,
            "ok": d <= tol + 1e-12,
        }
    return {
        "max_abs_metric_diff": max((x["max_abs_diff"] for x in groups.values()), default=0.0),
        "within_tolerance": all(x["ok"] for x in groups.values()),
        "groups": groups,
    }


# Subsets where a question without gold is tolerated (test fixtures).
TEST_SUBSETS = frozenset({"ci"})


class EvalSetupError(Exception):
    pass


class CrossCheckError(Exception):
    pass


@dataclass
class RunOutcome:
    run_id: str
    config: RetrievalConfig
    subset: str
    metrics: dict[str, Any]
    record: dict[str, Any]
    same_key_runs: list[dict[str, Any]] = field(default_factory=list)
    rebuilt_index_runs: list[dict[str, Any]] = field(default_factory=list)


def compute_run_key(
    corpus_hash: str,
    embeddings_hashes: dict[str, Any],
    config_hash: str,
    code: str,
    search_mode: str,
    sample: str | None = None,
) -> str:
    parts: list[Any] = [corpus_hash, embeddings_hashes, config_hash, code, search_mode]
    if sample is not None:  # only when set, so every earlier run_key is unchanged
        parts.append(sample)
    blob = json.dumps(
        parts,
        sort_keys=True,
        separators=(",", ":"),
    )
    return hashlib.sha256(blob.encode()).hexdigest()


def _percentile(values: list[float], p: float) -> float:
    s = sorted(values)
    return s[min(len(s) - 1, round(p * (len(s) - 1)))]


# Fixed question samples of a subset (e.g. the rerank top-N sweep on 500 dev2000
# questions): the same stratified, hashed selection as the subsets, with its own seed, so
# a sample is reproducible and independent of the subset's own ordering.
SAMPLE_SEED = "rag-eval-lab-v1:sample"


def sample_label(subset: str, sample: int | None) -> str:
    return subset if sample is None else f"{subset}/sample{sample}"


class Reranker(Protocol):
    revision_info: dict[str, Any]

    def score(self, query: str, passages: list[str]) -> list[float]: ...


def retrieve_one(
    conn: Connection,
    config: RetrievalConfig,
    spec: EmbedderSpec | None,
    corpus_id: int,
    text: str,
    qvec: np.ndarray | None,
    reranker: Reranker | None = None,
) -> tuple[list[tuple[int, float]], dict[str, float]]:
    """One question through the config: (chunk id, score) best first, to config.depth,
    and the stage timings in ms."""
    query = eval_query_text(text)
    timings: dict[str, float] = {}
    if config.retriever == "fts":
        hits = fts_search(conn, query, config.depth, config.max_lexemes, corpus_id=corpus_id)
        return [(h.chunk_id, h.score) for h in hits], timings
    if config.retriever == "dense":
        dhits = dense_search(
            conn,
            spec.id,
            qvec,
            config.depth,
            corpus_id,
            mode=config.search_mode,
            ef_search=config.ef_search,
        )
        return [(h.chunk_id, h.score) for h in dhits], timings
    params = HybridParams(
        candidates=config.candidates,
        rrf_k=config.rrf_k,
        search_mode=config.search_mode,
        ef_search=config.ef_search,
        max_lexemes=config.max_lexemes,
    )
    result = hybrid_search(conn, query, qvec, spec.id, corpus_id, params)
    timings.update({f"{k}_ms": v for k, v in result.timings_ms.items()})
    ranked = result.fused[: config.depth]
    if config.rerank is not None:
        if reranker is None:
            raise EvalSetupError("rerank config without a reranker")
        t0 = time.perf_counter()
        head = ranked[: config.rerank.top_n]
        hits = hits_for_ids(conn, head, corpus_id)
        if [h.chunk_id for h in hits] != [c for c, _ in head]:
            raise EvalSetupError("rerank candidates are missing from the corpus")
        scores = reranker.score(query, [document_text(h.title, h.text) for h in hits])
        ranked = rerank_order(ranked, scores, config.rerank.top_n)
        timings["rerank_ms"] = round((time.perf_counter() - t0) * 1000, 2)
    return ranked, timings


def run_retrieval_eval(
    conn: Connection,
    config: RetrievalConfig,
    subset: str,
    threads: int | None = None,
    reranker: Reranker | None = None,
    sample: int | None = None,
) -> RunOutcome:
    """conn: ops role, autocommit=True, pgvector types registered. `reranker`: required
    for configs with `rerank` (loaded by the caller in ml-cli)."""
    corpus = conn.execute(CORPUS_SQL, {"name": ADAPTER_NAME, "subset": subset}).fetchone()
    if corpus is None:
        raise EvalSetupError(f"subset {subset!r} is not ingested")
    corpus_id, corpus_hash, corpus_size, corpus_status, dataset_revision = corpus
    if corpus_status != "ready" or not corpus_hash:
        raise EvalSetupError(f"corpus {corpus_id} is not ready (re-run ingest)")
    questions = conn.execute(QUESTIONS_SQL, {"corpus_id": corpus_id}).fetchall()
    if sample is not None:
        from rag_eval_ml.subsets import QuestionRef, select_subset

        keep = set(
            select_subset((QuestionRef(id=q[1], type=q[3]) for q in questions), sample, SAMPLE_SEED)
        )
        questions = [q for q in questions if q[1] in keep]
    n_without_gold = sum(1 for q in questions if not q[4])
    if n_without_gold and subset not in TEST_SUBSETS:
        raise EvalSetupError(
            f"{n_without_gold} questions of {subset} have no gold paragraph (lost at ingest)"
        )

    model_revisions: dict[str, Any] = {"dataset": {"hotpotqa": dataset_revision}}
    embedding_set_ids: list[int] = []
    embeddings_hashes: dict[str, Any] = {}
    qvecs: dict[int, np.ndarray] = {}
    spec = None
    if config.rerank is not None:
        if reranker is None:
            raise EvalSetupError("this config reranks: load the reranker (ml-cli)")
        model_revisions[config.rerank.model] = reranker.revision_info
    if config.retriever in ("dense", "hybrid"):
        spec = get_spec(config.embedder or "")
        key = {"corpus_id": corpus_id, "embedder_id": spec.id}
        es = conn.execute(EMBEDDING_SET_SQL, key).fetchone()
        if es is None or es[1] != "ready":
            raise EvalSetupError(f"no ready embedding set for {spec.id} on {subset} (run embed)")
        set_id, _, emb_hash, q_hash, index_params, _ = es
        if config.search_mode == "hnsw":
            n_sets = conn.execute(SETS_PER_EMBEDDER_SQL, key).fetchone()[0]
            if n_sets != 1:
                raise EvalSetupError(
                    f"hnsw needs one corpus per embedder in the database; {spec.id} has {n_sets}"
                )
        embedding_set_ids = [set_id]
        embeddings_hashes = {
            spec.id: {"embeddings_hash": emb_hash, "question_embeddings_hash": q_hash}
        }
        if config.search_mode == "hnsw":
            # The graph: build_id (written by build_hnsw) and the index's oid and
            # relfilenode at eval time (also changes on a rebuild that bypasses build_hnsw).
            ident = conn.execute(INDEX_IDENTITY_SQL, {"embedder_id": spec.id}).fetchone()
            if ident is None:
                raise EvalSetupError(f"no HNSW index for {spec.id} (run `ml index`)")
            embeddings_hashes[spec.id]["index_params"] = {
                **{k: index_params.get(k) for k in ("m", "ef_construction", "build_id")},
                "index_oid": ident[0],
                "index_relfilenode": ident[1],
            }
        model_revisions[spec.id] = spec.revision_info()
        qvecs = {int(q): as_array(v) for q, v in conn.execute(QUESTION_VECTORS_SQL, key).fetchall()}
        missing = [q[0] for q in questions if q[0] not in qvecs]
        if missing:
            raise EvalSetupError(f"{len(missing)} questions have no {spec.id} vector")

    code = code_version()
    host = {**host_info(threads), **db_versions(conn)}
    label = sample_label(subset, sample)
    run_key = compute_run_key(
        corpus_hash,
        embeddings_hashes,
        config.config_hash,
        code,
        config.search_mode,
        None if sample is None else f"{label}:{SAMPLE_SEED}",
    )
    run_id = str(uuid.uuid4())
    record = {
        "id": run_id,
        "config_name": config.name,
        "config": Jsonb(config.canonical() | {"description": config.description}),
        "config_hash": config.config_hash,
        "corpus_id": corpus_id,
        "corpus_hash": corpus_hash,
        "corpus_size": corpus_size,
        "subset": label,
        "n_questions": len(questions),
        "code_version": code,
        "model_revisions": Jsonb(model_revisions),
        "host": Jsonb(host),
        "embedding_set_ids": embedding_set_ids,
        "embeddings_hashes": Jsonb(embeddings_hashes),
        "search_mode": config.search_mode,
        "run_key": run_key,
        "live_available": config.live_equivalent,
    }
    conn.execute(INSERT_RUN_SQL, record)
    t_run = time.perf_counter()
    try:
        items: list[Judged] = []
        result_rows = []
        per_q_rows: list[tuple[str, dict[str, float]]] = []
        latencies: list[float] = []
        for qid, ext_id, text, qtype, gold_ids in questions:
            t0 = time.perf_counter()
            ranked, stage_ms = retrieve_one(
                conn, config, spec, corpus_id, text, qvecs.get(qid), reranker
            )
            ms = (time.perf_counter() - t0) * 1000
            latencies.append(ms)
            ranking = tuple(c for c, _ in ranked)
            gold = frozenset(int(g) for g in gold_ids)
            m = question_metrics(ranking, gold, config.ks)
            ranks = gold_rank_map(ranking, gold)
            items.append(Judged(qid=ext_id, qtype=qtype, gold=gold, ranking=ranking))
            per_q_rows.append((qtype, m))
            top = ranked[: config.store_top]
            result_rows.append(
                (
                    run_id,
                    qid,
                    [c for c, _ in top],
                    [s for _, s in top],
                    sorted(gold),
                    [ranks[g] for g in sorted(gold)],
                    Jsonb(m),
                    Jsonb({"retrieval_ms": round(ms, 3), **stage_ms}),
                )
            )
        metrics: dict[str, Any] = aggregate(per_q_rows)
        metrics["latency_ms"] = {
            "p50": round(statistics.median(latencies), 3),
            "p95": round(_percentile(latencies, 0.95), 3),
            "mean": round(statistics.fmean(latencies), 3),
            "host_label": host["label"],
        }
        metrics["depth"] = config.depth
        metrics["n_questions_without_gold"] = n_without_gold
        if ranx_available():
            from importlib.metadata import version

            check = cross_check(items, config.ks, config.depth)
            check["ranx_version"] = version("ranx")
            if check["max_abs_diff"] > TOLERANCE:
                raise CrossCheckError(f"own metrics != ranx: {check}")
            metrics["ranx_check"] = {"status": "pass", "tolerance": TOLERANCE, **check}
        else:
            metrics["ranx_check"] = {"status": "skipped", "reason": "ranx not installed"}
        with conn.transaction(), conn.cursor() as cur, cur.copy(COPY_RESULTS_SQL) as copy:
            for row in result_rows:
                copy.write_row(row)
        duration_ms = round((time.perf_counter() - t_run) * 1000)
        conn.execute(
            COMPLETE_RUN_SQL, {"metrics": Jsonb(metrics), "duration_ms": duration_ms, "id": run_id}
        )
    except BaseException as exc:  # also KeyboardInterrupt / SystemExit: never leave "running"
        conn.execute(
            FAIL_RUN_SQL,
            {
                "notes": f"{type(exc).__name__}: {exc}"[:2000],
                "duration_ms": round((time.perf_counter() - t_run) * 1000),
                "id": run_id,
            },
        )
        raise
    record["duration_ms"] = duration_ms
    same = [
        {"id": str(r[0]), "metrics": r[1], "created_at": r[2].isoformat()}
        for r in conn.execute(SAME_KEY_SQL, {"run_key": run_key, "id": run_id}).fetchall()
    ]
    rebuilt = []
    if config.search_mode == "hnsw":
        for r in conn.execute(
            REBUILT_SQL,
            {
                "config_hash": config.config_hash,
                "corpus_hash": corpus_hash,
                "code_version": code,
                "run_key": run_key,
            },
        ).fetchall():
            if _without_build(r[3]) != _without_build(embeddings_hashes):
                continue  # other vectors, not just another build of the same index
            rebuilt.append(
                {"id": str(r[0]), "created_at": r[2].isoformat(), **rebuild_check(metrics, r[1])}
            )
    return RunOutcome(
        run_id=run_id,
        config=config,
        subset=label,
        metrics=metrics,
        record={k: (v.obj if isinstance(v, Jsonb) else v) for k, v in record.items()},
        same_key_runs=same,
        rebuilt_index_runs=rebuilt,
    )


GRAPH_IDENTITY_KEYS = ("build_id", "index_oid", "index_relfilenode")


def _without_build(hashes: dict[str, Any]) -> dict[str, Any]:
    """embeddings_hashes with the index build id removed (same vectors, any graph)."""
    out = {}
    for emb, h in hashes.items():
        h = dict(h)
        if "index_params" in h:
            h["index_params"] = {
                k: v for k, v in h["index_params"].items() if k not in GRAPH_IDENTITY_KEYS
            }
        out[emb] = h
    return out


QUALITY_PREFIXES = ("recall@", "hit@", "both_hit@", "mrr", "ndcg@")


def quality_metrics(metrics: dict[str, Any]) -> dict[str, dict[str, float]]:
    """The metric groups (overall / bridge / comparison) without latency and checks."""
    return {
        g: {k: v for k, v in vals.items() if k.startswith(QUALITY_PREFIXES)}
        for g, vals in metrics.items()
        if g in ("overall", "bridge", "comparison")
    }


def max_metric_diff(a: dict[str, Any], b: dict[str, Any]) -> float:
    qa, qb = quality_metrics(a), quality_metrics(b)
    diff = 0.0
    for g in qa:
        for k in qa[g]:
            other = qb.get(g, {}).get(k)
            diff = max(diff, abs(qa[g][k] - other) if other is not None else float("inf"))
    return diff
