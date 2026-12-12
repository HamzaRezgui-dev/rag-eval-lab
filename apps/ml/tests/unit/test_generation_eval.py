"""gen200 eval plumbing without a database or a model: sample selection, the resumable
generate phase, the internal-route client, status mapping, scoring and the run-wide
versioning check."""

import io
import json
import urllib.error

import pytest

from rag_eval_ml.eval import generation as gen
from rag_eval_ml.subsets import QuestionRef


def _questions(n_bridge=40, n_comp=10):
    qs = {}
    for i in range(n_bridge + n_comp):
        ext = f"{i:024x}"
        qtype = "bridge" if i < n_bridge else "comparison"
        gold = (100 + i, 200 + i)
        qs[ext] = gen.Question(i + 1, ext, f"question {i}?", f"answer {i}", qtype, gold)
    return qs


# --- sample ------------------------------------------------------------------------------


def test_gen200_is_stratified_hashed_and_order_independent():
    qs = _questions(1600, 400)
    ids = gen.sample_ids(qs, 200, None)
    assert len(ids) == 200 == len(set(ids))
    types = [qs[i].qtype for i in ids]
    assert (types.count("bridge"), types.count("comparison")) == (160, 40)
    shuffled = dict(reversed(list(qs.items())))
    assert gen.sample_ids(shuffled, 200, None) == ids
    # own seed: not the same questions as the sample500 or subset seed would pick
    from rag_eval_ml.subsets import select_subset

    refs = [QuestionRef(q.external_id, q.qtype) for q in qs.values()]
    assert select_subset(refs, 200) != ids


def test_a_smaller_sample_is_a_stratified_part_of_gen200():
    qs = _questions(1600, 400)
    full = gen.sample_ids(qs, 200, None)
    part = gen.sample_ids(qs, 50, None)
    assert set(part) <= set(full) and len(part) == 50
    assert [i for i in full if i in set(part)] == part  # gen200 order kept
    types = [qs[i].qtype for i in part]
    assert (types.count("bridge"), types.count("comparison")) == (40, 10)


def test_the_committed_sample_file_must_match_the_rule(tmp_path):
    qs = _questions(1600, 400)
    ids = gen.sample_ids(qs, 200, None)
    f = tmp_path / "gen200.txt"
    f.write_text("\n".join(ids) + "\n")
    assert gen.sample_ids(qs, 200, f) == ids
    f.write_text("\n".join(ids[1:]) + "\n")
    with pytest.raises(gen.GenerationSetupError, match="differs"):
        gen.sample_ids(qs, 200, f)
    with pytest.raises(gen.GenerationSetupError, match="> gen200"):
        gen.sample_ids(qs, 201, None)
    with pytest.raises(gen.GenerationSetupError, match="missing"):
        gen.sample_ids(qs, 200, tmp_path / "absent.txt")


def test_ids_sha256_depends_on_order():
    assert gen.ids_sha256(["a", "b"]) != gen.ids_sha256(["b", "a"])


# --- generate (resumable) ----------------------------------------------------------------


class FakeClient:
    def __init__(self, fail_at=None):
        self.calls = []
        self.fail_at = fail_at

    def answer(self, question, config, k, question_id):
        self.calls.append((question, config, k, question_id))
        if self.fail_at is not None and len(self.calls) == self.fail_at:
            raise KeyboardInterrupt
        return 200, {"result": "done", "answer": "x"}, 12.5


def test_generate_appends_each_answer_and_resumes_where_it_stopped(tmp_path):
    qs = _questions(8, 2)
    ids = list(qs)
    raw = tmp_path / "raw.jsonl"
    c1 = FakeClient(fail_at=4)
    with pytest.raises(KeyboardInterrupt):
        gen.generate(c1, qs, ids, "dense", 3, raw)
    assert len(gen.read_raw(raw)) == 3  # written as they arrived
    c2 = FakeClient()
    info = gen.generate(c2, qs, ids, "dense", 3, raw)
    assert info["already_done"] == 3 and info["asked"] == 7
    assert [c[3] for c in c2.calls] == ids[3:]
    rows = gen.read_raw(raw)
    assert [r["question_id"] for r in rows] == ids
    assert rows[0] == {
        "question_id": ids[0],
        "config": "dense",
        "k": 3,
        "http_status": 200,
        "wall_ms": 12.5,
        "response": {"result": "done", "answer": "x"},
    }
    # dataset text and questionId go to the api, never anything else
    assert c2.calls[0] == (qs[ids[3]].text, "dense", 3, ids[3])
    c3 = FakeClient()
    assert gen.generate(c3, qs, ids, "dense", 3, raw)["asked"] == 0 and c3.calls == []


def test_generate_refuses_a_file_of_another_config_or_k(tmp_path):
    qs = _questions(2, 1)
    raw = tmp_path / "raw.jsonl"
    gen.generate(FakeClient(), qs, list(qs), "dense", 3, raw)
    with pytest.raises(gen.GenerationSetupError, match="k=3"):
        gen.generate(FakeClient(), qs, list(qs), "dense", 5, raw)


def test_generate_limit(tmp_path):
    qs = _questions(5, 0)
    c = FakeClient()
    gen.generate(c, qs, list(qs), "dense", 3, tmp_path / "r.jsonl", limit=2)
    assert len(c.calls) == 2


# --- internal client -----------------------------------------------------------------------


class _Resp:
    def __init__(self, status, body):
        self.status = status
        self._body = json.dumps(body).encode()

    def read(self):
        return self._body

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


def _http_error(code, body, retry_after=None):
    headers = {} if retry_after is None else {"Retry-After": retry_after}
    return urllib.error.HTTPError("u", code, "x", headers, io.BytesIO(json.dumps(body).encode()))


def test_client_needs_a_real_token():
    with pytest.raises(gen.GenerationSetupError, match="INTERNAL_TOKEN"):
        gen.InternalAnswerClient("http://api:3001", "short")


def test_client_sends_bearer_and_body_and_retries_503(monkeypatch):
    seen, slept = [], []
    responses = [_http_error(503, {"code": "busy"}, "2"), _Resp(200, {"result": "done"})]

    def urlopen(req, timeout):
        seen.append(req)
        r = responses.pop(0)
        if isinstance(r, Exception):
            raise r
        return r

    monkeypatch.setattr(gen.urllib.request, "urlopen", urlopen)
    c = gen.InternalAnswerClient("http://api:3001/", "t" * 32, sleep=slept.append)
    status, body, _ = c.answer("Who?", "dense", 3, "a" * 24)
    assert (status, body, slept) == (200, {"result": "done"}, [2])
    req = seen[0]
    assert req.full_url == "http://api:3001/internal/answer"
    assert req.get_header("Authorization") == "Bearer " + "t" * 32
    assert json.loads(req.data) == {
        "question": "Who?",
        "config": "dense",
        "k": 3,
        "questionId": "a" * 24,
    }


def test_client_returns_non_retryable_errors(monkeypatch):
    def urlopen(req, timeout):
        raise _http_error(422, {"code": "question_too_long"})

    monkeypatch.setattr(gen.urllib.request, "urlopen", urlopen)
    c = gen.InternalAnswerClient("http://api:3001", "t" * 32, sleep=lambda s: None)
    assert c.answer("Q", "dense", 3, "a" * 24)[:2] == (422, {"code": "question_too_long"})


# --- scoring -------------------------------------------------------------------------------


def _row(ext, resp, http=200, k=3):
    return {
        "question_id": ext,
        "config": "dense",
        "k": k,
        "http_status": http,
        "wall_ms": 5.0,
        "response": resp,
    }


def _done(answer, cited, in_prompt, outcome="answered", build="b13119-d2640767"):
    return {
        "result": "done",
        "outcome": outcome,
        "answer": answer,
        "citations": cited,
        "passagesInPrompt": in_prompt,
        "retrieved": [
            {"chunkId": c, "rank": i + 1, "score": 0.9 - i / 10} for i, c in enumerate(in_prompt)
        ],
        "timings": {"ttftMs": 4000, "promptTokens": 350, "genTokS": 10.5},
        "llamaBuild": build,
        "generation": {"promptVersion": "pv1", "kGen": 3, "config": "dense", "seed": 1234},
    }


def test_status_mapping():
    assert gen.status_of(_row("a", _done("x", [], [1]))) == "answered"
    assert gen.status_of(_row("a", _done("", [], [], outcome="no_passages"))) == "no_passages"
    assert gen.status_of(_row("a", {"result": "error", "error": {"code": "invalid_output"}})) == (
        "invalid_output"
    )
    assert gen.status_of(_row("a", {"code": "busy"}, http=503)) == "http_503"


class FakeScorer:
    def __init__(self):
        self.revision_info = {"hf_repo": "fake"}
        self.pairs = []

    def score(self, pairs):
        self.pairs.extend(pairs)
        return [0.25 if "Second" in p else 0.75 for p, _ in pairs]


def test_score_rows_metrics_hhem_premises_and_skips():
    qs = _questions(3, 1)
    ids = list(qs)
    q0, q1, q2, q3 = (qs[i] for i in ids)
    chunks = {q0.gold[0]: ("First", "one."), 7: ("Second", "two."), q0.gold[1]: ("Third", "3.")}
    rows = [
        # cites passage q0.gold[0] only: premise = that passage; hhem_all = all 3
        _row(q0.external_id, _done(q0.answer, [q0.gold[0]], [q0.gold[0], 7, q0.gold[1]])),
        # no citation: premise = every passage in the prompt
        _row(q1.external_id, _done("wrong", [], [7])),
        # abstention: no HHEM
        _row(q2.external_id, _done("not in the passages", [], [7])),
        _row(q3.external_id, {"result": "error", "error": {"code": "invalid_output"}}),
    ]
    chunks[7] = ("Second", "two.")
    scorer = FakeScorer()
    per_q, m = gen.score_rows(rows, qs, chunks, scorer)
    assert scorer.pairs[0] == ("First. one.", q0.answer)
    assert scorer.pairs[1] == ("First. one.\n\nSecond. two.\n\nThird. 3.", q0.answer)
    assert scorer.pairs[2] == ("Second. two.", "wrong")
    assert len(scorer.pairs) == 4  # q2 abstained, q3 invalid: nothing scored
    assert [p["hhem"] for p in per_q] == [0.75, 0.25, None, None]
    o = m["overall"]
    assert (o["n"], o["n_answered"], o["n_invalid_output"]) == (4, 3, 1)
    assert o["em"] == 0.25 and o["compliance_rate"] == 0.75
    assert o["citation_precision"] == 1.0
    assert o["citation_recall"] == pytest.approx(0.5 / 3, abs=1e-6)
    assert o["hhem"] == 0.5 and o["hhem_n"] == 2
    assert m["statuses"] == {"answered": 3, "invalid_output": 1}
    assert m["timings_answered"]["ttftMs"]["p50"] == 4000
    assert per_q[0]["retrieved"] == [q0.gold[0], 7, q0.gold[1]]
    assert gen._gold_ranks(per_q[0]["retrieved"], q0.gold) == [1, 3]


def test_score_rows_without_hhem():
    qs = _questions(1, 0)
    (q,) = qs.values()
    per_q, m = gen.score_rows(
        [_row(q.external_id, _done(q.answer, [], [q.gold[0]]))], qs, {q.gold[0]: ("T", "x")}, None
    )
    assert per_q[0]["hhem"] is None and m["hhem_scored"] is False and m["overall"]["em"] == 1.0


def test_versioning_must_be_one_value_across_the_run():
    rows = [_row("a", _done("x", [], [1])), _row("b", _done("y", [], [1]))]
    v = gen.versioning(rows)
    assert v["promptVersion"] == "pv1" and v["llamaBuild"] == "b13119-d2640767"
    rows.append(_row("c", _done("z", [], [1], build="b99999-other")))
    with pytest.raises(gen.GenerationSetupError, match="llamaBuild"):
        gen.versioning(rows)


def test_run_config_is_hashed_with_the_served_retrieval_config():
    cfg = gen.run_config(
        "dense",
        3,
        "gen200",
        ["a", "b"],
        {"promptVersion": "pv1", "kGen": 3, "config": "dense", "seed": 1234},
    )
    assert cfg["retrieval"]["search_mode"] == "hnsw" and cfg["retrieval"]["ef_search"] == 200
    assert cfg["generation"] == {"promptVersion": "pv1", "seed": 1234}
    other = gen.run_config("dense", 5, "gen200", ["a", "b"], {"promptVersion": "pv1"})
    assert gen.config_hash(cfg) != gen.config_hash(other)
