"""`ml eval generation`: the gen200 answer eval through the api's `/internal/answer`.

Two phases with a file between them (raw -> scored -> stored), so a long run can stop
and resume, and scoring never competes with the generator for CPU:

1. generate: every question of the sample goes to `POST /internal/answer` (the demo's
   own pipeline: same retrieval, prompt, budget, schema, lane G and llm; ADR-041), one at
   a time, as a dataset question (`questionId`, so the prompt uses the dataset text,
   PI-8). Each response is appended to a JSONL file as soon as it arrives; a rerun skips
   the questions already in the file. Nothing is scored here.
2. score: reads the JSONL, computes EM/F1/citations/compliance (`genmetrics`) and HHEM
   (own loader, `rag_eval_ml.hhem`), and stores one `eval_run` (kind `generation`) with
   one `eval_result` per question, then returns the metrics for the reports.

The sample (`gen200`): 200 questions of the served corpus (dev2000), chosen with the
same stratified, hashed rule as every subset (`subsets.select_subset`) and the seed
GEN200_SEED; `--sample N` takes the first N of that list in the same rule (used for a
measured scope cut). The id list is committed in `eval/samples/gen200.txt`; its sha256
is part of the run config.

HHEM premise and hypothesis (plan section 9): hypothesis = the answer; premise = the
cited passages in prompt order (all passages in the prompt if none is cited), as full
chunk text "title. text" (the prompt may hold a passage cut at a sentence boundary to
fit the budget; HHEM sees the whole paragraph). A second variant uses every passage in
the prompt. Abstentions ("not in the passages") get no HHEM score.
"""

from __future__ import annotations

import hashlib
import json
import logging
import statistics
import time
import urllib.error
import urllib.request
import uuid
from collections.abc import Iterable, Sequence
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Any, Protocol

from psycopg import Connection
from psycopg.types.json import Jsonb

from rag_eval_ml.adapters.hotpotqa import ADAPTER_NAME
from rag_eval_ml.eval import genmetrics as gm
from rag_eval_ml.eval.config import load_config
from rag_eval_ml.subsets import QuestionRef, select_subset

log = logging.getLogger("rag_eval_ml.eval.generation")

GEN200_SEED = "rag-eval-lab-v1:gen200"
GEN200_SIZE = 200
# api config name -> the eval config file ml-serve serves it from (retrieval/pg.py)
LIVE_CONFIG_FILES = {"fts": "fts", "dense": "dense-bge-hnsw", "hybrid": "hybrid"}
HTTP_TIMEOUT_S = 150.0  # api deadline is 120 s (ASK_DEADLINE_MS)
MAX_RETRIES = 6  # 503 with Retry-After (lane G busy, breaker open)

QUESTIONS_SQL = """
SELECT q.id, q.external_id, q.text, q.answer, q.qtype,
       coalesce(array_agg(g.chunk_id ORDER BY g.chunk_id) FILTER (WHERE g.chunk_id IS NOT NULL),
                ARRAY[]::bigint[])
FROM question q LEFT JOIN question_gold g ON g.question_id = q.id
WHERE q.corpus_id = %(corpus_id)s
GROUP BY q.id, q.external_id, q.text, q.answer, q.qtype
ORDER BY q.id
"""
CORPUS_SQL = """
SELECT id, corpus_hash, n_chunks, status, dataset_revision FROM corpus
WHERE name = %(name)s AND subset = %(subset)s
"""
CHUNKS_SQL = """
SELECT id, title, text FROM chunk WHERE corpus_id = %(corpus_id)s AND id = ANY(%(ids)s)
"""
EMBEDDING_SET_SQL = """
SELECT id, embeddings_hash, question_embeddings_hash, index_params FROM embedding_set
WHERE corpus_id = %(corpus_id)s AND embedder_id = %(embedder_id)s AND status = 'ready'
"""
INSERT_RUN_SQL = """
INSERT INTO eval_run (id, kind, config_name, config, config_hash, corpus_id, corpus_hash,
                      corpus_size, subset, n_questions, code_version, model_revisions, host,
                      embedding_set_ids, embeddings_hashes, search_mode, run_key,
                      live_available, status)
VALUES (%(id)s, 'generation', %(config_name)s, %(config)s, %(config_hash)s, %(corpus_id)s,
        %(corpus_hash)s, %(corpus_size)s, %(subset)s, %(n_questions)s, %(code_version)s,
        %(model_revisions)s, %(host)s, %(embedding_set_ids)s, %(embeddings_hashes)s,
        %(search_mode)s, %(run_key)s, %(live_available)s, 'running')
"""
COMPLETE_RUN_SQL = """
UPDATE eval_run SET status = 'complete', metrics = %(metrics)s, duration_ms = %(duration_ms)s,
                    notes = %(notes)s
WHERE id = %(id)s
"""
FAIL_RUN_SQL = """
UPDATE eval_run SET status = 'failed', notes = %(notes)s, duration_ms = %(duration_ms)s
WHERE id = %(id)s
"""
COPY_RESULTS_SQL = """
COPY eval_result (run_id, question_id, ranked_chunk_ids, scores, gold_chunk_ids, gold_ranks,
                  metrics, answer, citations, em, f1, hhem, timings) FROM STDIN
"""


class GenerationSetupError(Exception):
    pass


@dataclass(frozen=True)
class Question:
    id: int
    external_id: str
    text: str
    answer: str
    qtype: str
    gold: tuple[int, ...]


# --- sample ------------------------------------------------------------------------------


def select_gen200(refs: Iterable[QuestionRef], n: int = GEN200_SIZE) -> list[str]:
    return select_subset(refs, n, GEN200_SEED)


def ids_sha256(ids: Sequence[str]) -> str:
    return hashlib.sha256("\n".join(ids).encode()).hexdigest()


def read_sample_file(path: Path) -> list[str]:
    return [ln.strip() for ln in path.read_text(encoding="utf-8").splitlines() if ln.strip()]


def load_corpus(conn: Connection, subset: str) -> tuple[tuple, dict[str, Question]]:
    corpus = conn.execute(CORPUS_SQL, {"name": ADAPTER_NAME, "subset": subset}).fetchone()
    if corpus is None or corpus[3] != "ready":
        raise GenerationSetupError(f"subset {subset!r} is not ingested and ready")
    rows = conn.execute(QUESTIONS_SQL, {"corpus_id": corpus[0]}).fetchall()
    qs = {
        r[1]: Question(int(r[0]), r[1], r[2], r[3], r[4], tuple(int(g) for g in r[5])) for r in rows
    }
    return corpus, qs


def sample_ids(questions: dict[str, Question], n: int, sample_file: Path | None) -> list[str]:
    """The first n of gen200 (rule above). With a committed sample file, the file must be
    exactly what the rule selects on this corpus, so the list cannot drift silently."""
    rule = select_gen200(QuestionRef(q.external_id, q.qtype) for q in questions.values())
    if sample_file is not None:
        if not sample_file.exists():
            raise GenerationSetupError(f"{sample_file} is missing (the committed gen200 ids)")
        committed = read_sample_file(sample_file)
        if committed != rule:
            raise GenerationSetupError(
                f"{sample_file} differs from the gen200 rule on this corpus "
                f"({len(committed)} vs {len(rule)} ids)"
            )
    if n > len(rule):
        raise GenerationSetupError(f"sample {n} > gen200 size {len(rule)}")
    if n == len(rule):
        return rule
    # A smaller sample keeps the stratification: the same rule with n on the gen200 set.
    chosen = set(select_gen200((QuestionRef(i, questions[i].qtype) for i in rule), n))
    return [i for i in rule if i in chosen]


# --- phase 1: generate -----------------------------------------------------------------


class AnswerClient(Protocol):
    def answer(
        self, question: str, config: str, k: int, question_id: str
    ) -> tuple[int, dict[str, Any], float]: ...


class InternalAnswerClient:
    """POST /internal/answer with the internal bearer token (stdlib only). Retries a 503
    (lane G busy, breaker open) after its Retry-After, at most MAX_RETRIES times."""

    def __init__(self, base_url: str, token: str, timeout: float = HTTP_TIMEOUT_S, sleep=None):
        if len(token) < 32:
            raise GenerationSetupError("INTERNAL_TOKEN must be set (32+ characters)")
        self.url = base_url.rstrip("/") + "/internal/answer"
        self._token = token
        self.timeout = timeout
        self._sleep = sleep or time.sleep

    def answer(self, question: str, config: str, k: int, question_id: str):
        body = json.dumps(
            {"question": question, "config": config, "k": k, "questionId": question_id}
        ).encode()
        for attempt in range(MAX_RETRIES + 1):
            req = urllib.request.Request(  # noqa: S310 (internal URL from config)
                self.url,
                data=body,
                method="POST",
                headers={
                    "Content-Type": "application/json",
                    "Authorization": f"Bearer {self._token}",
                },
            )
            t0 = time.perf_counter()
            try:
                with urllib.request.urlopen(req, timeout=self.timeout) as resp:  # noqa: S310
                    payload = json.loads(resp.read().decode())
                    return resp.status, payload, (time.perf_counter() - t0) * 1000
            except urllib.error.HTTPError as exc:
                wall = (time.perf_counter() - t0) * 1000
                try:
                    payload = json.loads(exc.read().decode() or "{}")
                except ValueError:
                    payload = {}
                if exc.code == 503 and attempt < MAX_RETRIES:
                    retry = exc.headers.get("Retry-After", "5")
                    self._sleep(min(60, int(retry) if retry.isdigit() else 5))
                    continue
                return exc.code, payload, wall
        raise AssertionError("unreachable")


def read_raw(path: Path) -> list[dict[str, Any]]:
    if not path.exists():
        return []
    return [json.loads(ln) for ln in path.read_text(encoding="utf-8").splitlines() if ln.strip()]


def generate(
    client: AnswerClient,
    questions: dict[str, Question],
    ids: Sequence[str],
    config: str,
    k: int,
    raw_path: Path,
    limit: int | None = None,
    log_every: int = 10,
) -> dict[str, Any]:
    """Ask every id not yet in raw_path; append one JSON line per answer. Lines of an
    earlier run with another config or k are refused (one file per config and k)."""
    done = {}
    for row in read_raw(raw_path):
        if row["config"] != config or row["k"] != k:
            raise GenerationSetupError(f"{raw_path} holds {row['config']} k={row['k']} rows")
        done[row["question_id"]] = row
    todo = [i for i in ids if i not in done]
    if limit is not None:
        todo = todo[:limit]
    raw_path.parent.mkdir(parents=True, exist_ok=True)
    walls: list[float] = []
    t_start = time.perf_counter()
    with raw_path.open("a", encoding="utf-8", newline="\n") as out:
        for n, ext_id in enumerate(todo, 1):
            q = questions[ext_id]
            status, payload, wall = client.answer(q.text, config, k, ext_id)
            row = {
                "question_id": ext_id,
                "config": config,
                "k": k,
                "http_status": status,
                "wall_ms": round(wall, 1),
                "response": payload,
            }
            out.write(json.dumps(row, sort_keys=True, ensure_ascii=False) + "\n")
            out.flush()
            walls.append(wall)
            if n % log_every == 0 or n == len(todo):
                mean_s = statistics.fmean(walls) / 1000
                log.info(
                    json.dumps(
                        {
                            "event": "gen_progress",
                            "done": n,
                            "of": len(todo),
                            "mean_s_per_question": round(mean_s, 2),
                            "eta_min": round(mean_s * (len(todo) - n) / 60, 1),
                        }
                    )
                )
    return {
        "asked": len(todo),
        "already_done": len(done),
        "elapsed_s": round(time.perf_counter() - t_start, 1),
        "mean_wall_s": round(statistics.fmean(walls) / 1000, 3) if walls else None,
    }


# --- phase 2: score and store ------------------------------------------------------------


def status_of(row: dict[str, Any]) -> str:
    """answered | invalid_output | truncated | <other error or outcome> | http_<code>."""
    if row["http_status"] != 200:
        return f"http_{row['http_status']}"
    resp = row["response"]
    if resp.get("result") == "done":
        return "answered" if resp.get("outcome") == "answered" else str(resp.get("outcome"))
    if resp.get("result") == "error":
        return str((resp.get("error") or {}).get("code", "error"))
    return str(resp.get("result"))


class Scorer(Protocol):
    revision_info: dict[str, Any]

    def score(self, pairs: Sequence[tuple[str, str]]) -> list[float]: ...


def _gold_ranks(ranked: Sequence[int], gold: Sequence[int]) -> list[int | None]:
    pos = {c: i + 1 for i, c in enumerate(ranked)}
    return [pos.get(g) for g in sorted(gold)]


def _summary(values: list[float]) -> dict[str, float] | None:
    if not values:
        return None
    s = sorted(values)
    return {
        "p50": round(statistics.median(s), 1),
        "p95": round(s[min(len(s) - 1, round(0.95 * (len(s) - 1)))], 1),
        "mean": round(statistics.fmean(s), 1),
        "n": len(s),
    }


def score_rows(
    rows: Sequence[dict[str, Any]],
    questions: dict[str, Question],
    chunks: dict[int, tuple[str, str]],
    scorer: Scorer | None,
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Per-question results and the aggregated metrics."""
    per_q: list[dict[str, Any]] = []
    pairs: list[tuple[str, str]] = []
    pair_slots: list[tuple[int, str]] = []
    for row in rows:
        q = questions[row["question_id"]]
        resp = row["response"] if row["http_status"] == 200 else {}
        status = status_of(row)
        retrieved = [int(r["chunkId"]) for r in resp.get("retrieved", [])]
        scores = [float(r["score"]) for r in resp.get("retrieved", [])]
        in_prompt = [int(c) for c in resp.get("passagesInPrompt", [])]
        cited = [int(c) for c in resp.get("citations", [])]
        answer = resp.get("answer") if status == "answered" else None
        judged = gm.judge(q.qtype, status, answer, q.answer, cited, in_prompt, q.gold)
        item = {
            "q": q,
            "row": row,
            "judged": judged,
            "status": status,
            "retrieved": retrieved,
            "scores": scores,
            "in_prompt": in_prompt,
            "cited": cited,
            "answer": answer,
            "hhem": None,
            "hhem_all": None,
        }
        if status == "answered" and not judged.abstained and in_prompt:
            cited_set = set(cited)
            cited_order = [c for c in in_prompt if c in cited_set] or in_prompt
            idx = len(per_q)
            pairs.append((gm.premise_text([chunks[c] for c in cited_order]), answer or ""))
            pair_slots.append((idx, "hhem"))
            pairs.append((gm.premise_text([chunks[c] for c in in_prompt]), answer or ""))
            pair_slots.append((idx, "hhem_all"))
        per_q.append(item)
    if scorer is not None and pairs:
        for (idx, key), v in zip(pair_slots, scorer.score(pairs), strict=True):
            per_q[idx][key] = round(v, 6)
    judged_all = []
    for item in per_q:
        item["judged"] = replace(item["judged"], hhem=item["hhem"], hhem_all=item["hhem_all"])
        judged_all.append(item["judged"])
    metrics: dict[str, Any] = gm.aggregate(judged_all)
    statuses: dict[str, int] = {}
    for item in per_q:
        statuses[item["status"]] = statuses.get(item["status"], 0) + 1
    timings = [
        (item["row"].get("response") or {}).get("timings") or {}
        for item in per_q
        if item["status"] == "answered"
    ]
    metrics["statuses"] = dict(sorted(statuses.items()))
    metrics["timings_answered"] = {
        key: _summary([float(t[key]) for t in timings if t.get(key) is not None])
        for key in (
            "retrievalMs",
            "queueMs",
            "ttftMs",
            "promptTokens",
            "promptMs",
            "promptTokS",
            "genTokens",
            "genTokS",
        )
    }
    metrics["wall_ms"] = _summary([float(item["row"]["wall_ms"]) for item in per_q])
    metrics["hhem_scored"] = scorer is not None
    return per_q, metrics


def run_config(config: str, k: int, sample: str, ids: Sequence[str], prompt: dict) -> dict:
    """Canonical run config (hashed): retrieval config as served, k_gen, the decoding
    and prompt constants returned by the api, the sample and the HHEM rules."""
    retrieval = load_config(LIVE_CONFIG_FILES[config])
    return {
        "kind": "generation",
        "config": config,
        "retrieval": retrieval.canonical(),
        "retrieval_config_hash": retrieval.config_hash,
        "k_gen": k,
        "generation": {key: v for key, v in prompt.items() if key not in ("kGen", "config")},
        "sample": sample,
        "sample_seed": GEN200_SEED,
        "n_questions": len(ids),
        "ids_sha256": ids_sha256(ids),
        "hhem_premise": "cited passages in prompt order (all in prompt if none cited), "
        "full chunk text 'title. text'; variant hhem_all: every passage in the prompt",
        "hhem_hypothesis": "the answer",
    }


def config_hash(cfg: dict) -> str:
    return hashlib.sha256(
        json.dumps(cfg, sort_keys=True, separators=(",", ":")).encode()
    ).hexdigest()


def store_run(
    conn: Connection,
    corpus: tuple,
    subset_label: str,
    cfg: dict,
    per_q: list[dict[str, Any]],
    metrics: dict[str, Any],
    model_revisions: dict[str, Any],
    host: dict[str, Any],
    code: str,
    notes: str | None,
) -> str:
    """One eval_run (kind generation) + one eval_result per question, append-only."""
    from rag_eval_ml.embedders.registry import get_spec
    from rag_eval_ml.eval.runner import compute_run_key

    corpus_id, corpus_hash, corpus_size, _, _ = corpus
    retrieval = cfg["retrieval"]
    set_ids: list[int] = []
    emb_hashes: dict[str, Any] = {}
    if retrieval.get("embedder"):
        spec = get_spec(retrieval["embedder"])
        es = conn.execute(
            EMBEDDING_SET_SQL, {"corpus_id": corpus_id, "embedder_id": spec.id}
        ).fetchone()
        if es is None:
            raise GenerationSetupError(f"no ready {spec.id} embedding set")
        set_ids = [int(es[0])]
        emb_hashes = {
            spec.id: {
                "embeddings_hash": es[1],
                "question_embeddings_hash": es[2],
                "index_params": {key: (es[3] or {}).get(key) for key in ("m", "ef_construction")},
            }
        }
    h = config_hash(cfg)
    run_key = compute_run_key(
        corpus_hash, emb_hashes, h, code, retrieval["search_mode"], f"{subset_label}:{GEN200_SEED}"
    )
    run_id = str(uuid.uuid4())
    record = {
        "id": run_id,
        "config_name": f"gen-{cfg['config']}-k{cfg['k_gen']}",
        "config": Jsonb(cfg),
        "config_hash": h,
        "corpus_id": corpus_id,
        "corpus_hash": corpus_hash,
        "corpus_size": corpus_size,
        "subset": subset_label,
        "n_questions": len(per_q),
        "code_version": code,
        "model_revisions": Jsonb(model_revisions),
        "host": Jsonb(host),
        "embedding_set_ids": set_ids,
        "embeddings_hashes": Jsonb(emb_hashes),
        "search_mode": retrieval["search_mode"],
        "run_key": run_key,
        "live_available": True,
    }
    t0 = time.perf_counter()
    conn.execute(INSERT_RUN_SQL, record)
    try:
        with conn.transaction(), conn.cursor() as cur, cur.copy(COPY_RESULTS_SQL) as copy:
            for item in per_q:
                q: Question = item["q"]
                j: gm.Judged = item["judged"]
                resp = item["row"]["response"] if item["row"]["http_status"] == 200 else {}
                copy.write_row(
                    (
                        run_id,
                        q.id,
                        item["retrieved"],
                        item["scores"],
                        list(q.gold),
                        _gold_ranks(item["retrieved"], q.gold),
                        Jsonb(
                            {
                                "status": item["status"],
                                "abstained": j.abstained,
                                "n_citations": j.n_citations,
                                "citation_precision": j.citation_precision,
                                "citation_recall": j.citation_recall,
                                "gold_in_prompt_recall": j.gold_in_prompt_recall,
                                "hhem_all": item["hhem_all"],
                                "passages_in_prompt": item["in_prompt"],
                            }
                        ),
                        item["answer"],
                        item["cited"] if item["status"] == "answered" else None,
                        j.em,
                        j.f1,
                        item["hhem"],
                        Jsonb(
                            {
                                **(resp.get("timings") or {}),
                                "wall_ms": item["row"]["wall_ms"],
                                "request_id": resp.get("requestId"),
                            }
                        ),
                    )
                )
        conn.execute(
            COMPLETE_RUN_SQL,
            {
                "metrics": Jsonb(metrics),
                "duration_ms": round((time.perf_counter() - t0) * 1000),
                "notes": notes,
                "id": run_id,
            },
        )
    except BaseException as exc:
        conn.execute(
            FAIL_RUN_SQL,
            {
                "notes": f"{type(exc).__name__}: {exc}"[:2000],
                "duration_ms": round((time.perf_counter() - t0) * 1000),
                "id": run_id,
            },
        )
        raise
    return run_id


def load_chunks(conn: Connection, corpus_id: int, ids: Iterable[int]) -> dict[int, tuple[str, str]]:
    rows = conn.execute(CHUNKS_SQL, {"corpus_id": corpus_id, "ids": sorted(set(ids))}).fetchall()
    return {int(r[0]): (r[1], r[2]) for r in rows}


def versioning(rows: Sequence[dict[str, Any]]) -> dict[str, Any]:
    """The api-side versioning fields every stored row must agree on (EXP-11, SC-15)."""
    seen: dict[str, set] = {"promptVersion": set(), "llamaBuild": set(), "generation": set()}
    for row in rows:
        resp = row["response"] if row["http_status"] == 200 else {}
        gen = resp.get("generation")
        if gen:
            seen["generation"].add(json.dumps(gen, sort_keys=True))
            seen["promptVersion"].add(gen.get("promptVersion"))
        if resp.get("llamaBuild"):
            seen["llamaBuild"].add(resp["llamaBuild"])
    out = {}
    for key, vals in seen.items():
        if len(vals) != 1:
            raise GenerationSetupError(f"{key} is not one value across the run: {sorted(vals)}")
        (v,) = vals
        out[key] = json.loads(v) if key == "generation" else v
    return out
