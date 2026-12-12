"""End to end on Postgres: gen eval generate -> score -> store, with a fake /internal/answer
client and a fake HHEM scorer (no llm, no model). Checks what a stored generation run
must carry (threat model EXP-11: every versioning field non-null) and that the api's
read-only role sees it."""

from __future__ import annotations

from rag_eval_ml.eval import generation as gen

from .conftest import connect

PROMPT = {
    "promptVersion": "0123456789abcdef",
    "kGen": 3,
    "config": "fts",
    "maxTokens": 128,
    "temperature": 0,
    "seed": 1234,
    "passageBudget": 768,
    "passageCap": 256,
    "ctx": 1536,
}


class GoldClient:
    """Answers every question with its gold answer, the gold paragraphs first in the
    prompt and the first one cited; question 3 gets an invalid output."""

    def __init__(self, questions):
        self.questions = questions
        self.n = 0

    def answer(self, question, config, k, question_id):
        self.n += 1
        q = self.questions[question_id]
        if self.n == 3:
            return 200, {"result": "error", "error": {"code": "invalid_output"}}, 9.0
        in_prompt = list(q.gold)[:k]
        return (
            200,
            {
                "requestId": f"req-{self.n}",
                "result": "done",
                "outcome": "answered",
                "answer": q.answer,
                "citations": in_prompt[:1],
                "passagesInPrompt": in_prompt,
                "retrieved": [
                    {"chunkId": c, "rank": i + 1, "score": 1.0 - i / 10}
                    for i, c in enumerate(in_prompt)
                ],
                "timings": {"ttftMs": 1000, "promptTokens": 300, "genTokS": 11.0},
                "llamaBuild": "b13119-d2640767",
                "generation": PROMPT,
            },
            25.0,
        )


class HalfScorer:
    revision_info = {"hf_repo": "fake/hhem", "hf_revision": "0" * 40}  # noqa: RUF012

    def score(self, pairs):
        return [0.5 for _ in pairs]


def test_generate_score_store_round_trip(ingest_report, tmp_path):
    with connect("ops") as conn:
        corpus, questions = gen.load_corpus(conn, "ci")
        # the ci fixture keeps questions whose gold was lost at ingest; skip those here
        ids = [i for i in gen.sample_ids(questions, len(questions), None) if questions[i].gold]
        ids = ids[:10]
        raw = tmp_path / "raw.jsonl"
        gen.generate(GoldClient(questions), questions, ids, "fts", 3, raw)
        rows = gen.read_raw(raw)
        versions = gen.versioning(rows)
        chunk_ids = {c for r in rows for c in r["response"].get("passagesInPrompt", [])}
        chunks = gen.load_chunks(conn, corpus[0], chunk_ids)
        assert set(chunks) == chunk_ids
        per_q, metrics = gen.score_rows(rows, questions, chunks, HalfScorer())
        cfg = gen.run_config("fts", 3, "gen200/s10", ids, versions["generation"])
        revisions = {
            "generator": {"artifact_sha256": "a" * 64, "llama_build": versions["llamaBuild"]},
            "api": {"prompt_version": versions["promptVersion"], "image": "sha256:test"},
            "hhem": HalfScorer.revision_info,
        }
        host, label = {"label": "ci"}, "ci/gen200-s10"
        args = (corpus, label, cfg, per_q, metrics, revisions, host, "test", None)
        run_id = gen.store_run(conn, *args)
    assert metrics["overall"]["n"] == 10
    assert metrics["overall"]["em"] == 0.9  # 9 gold answers, 1 invalid output (counts 0)
    assert metrics["overall"]["compliance_rate"] == 0.9
    assert metrics["overall"]["citation_precision"] == 1.0
    assert metrics["overall"]["hhem"] == 0.5

    with connect("api_ro") as conn:  # the api can read what ops stored
        run = conn.execute(
            "SELECT kind, status, config_name, subset, n_questions, config, model_revisions, "
            "search_mode, run_key, metrics FROM eval_run WHERE id = %s",
            (run_id,),
        ).fetchone()
        results = conn.execute(
            "SELECT question_id, answer, citations, em, f1, hhem, metrics, timings, "
            "ranked_chunk_ids, gold_ranks FROM eval_result WHERE run_id = %s ORDER BY question_id",
            (run_id,),
        ).fetchall()
    kind, status, name, subset, n, config, model_revisions, mode, run_key, stored = run
    assert (kind, status, name, subset, n, mode) == (
        "generation",
        "complete",
        "gen-fts-k3",
        "ci/gen200-s10",
        10,
        "fts",
    )
    # EXP-11 / SC-15: prompt version, llama build, GGUF sha256 and k_gen are stored
    assert config["generation"]["promptVersion"] == "0123456789abcdef"
    assert config["k_gen"] == 3 and config["ids_sha256"] == gen.ids_sha256(ids)
    assert model_revisions["generator"]["llama_build"] == "b13119-d2640767"
    assert model_revisions["generator"]["artifact_sha256"] == "a" * 64
    assert run_key and stored["overall"]["em"] == 0.9
    assert len(results) == 10
    invalid = [r for r in results if r[6]["status"] == "invalid_output"]
    assert len(invalid) == 1 and invalid[0][1] is None and invalid[0][3] is None
    ok = [r for r in results if r[6]["status"] == "answered"]
    assert all(r[3] == 1.0 and r[5] == 0.5 and r[2] and r[7]["wall_ms"] == 25.0 for r in ok)
    assert all(r[9][0] == 1 for r in ok)  # first gold paragraph at rank 1
