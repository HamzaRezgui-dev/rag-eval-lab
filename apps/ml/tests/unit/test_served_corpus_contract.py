"""ml's side of the shared served-corpus cases (tests/contract/served_corpus_cases.json).
The api checks the same file in src/db/served-corpus.spec.ts, so a change to the parsing
of SERVE_SUBSET or to the none/one/ambiguous rule on one side fails on that side. The
SQL text itself is compared by the api test (ADR-036)."""

import json
from pathlib import Path

import pytest

from rag_eval_ml.adapters.hotpotqa import ADAPTER_NAME
from rag_eval_ml.config import Settings
from rag_eval_ml.retrieval.corpus import CorpusUnavailableError, resolve_corpus

CASES = json.loads(
    (Path(__file__).parents[1] / "contract" / "served_corpus_cases.json").read_text("utf-8")
)


@pytest.mark.parametrize("case", CASES["serve_subset"], ids=lambda c: repr(c["raw"]))
def test_serve_subset_parsing(monkeypatch, case):
    if case["raw"] is None:
        monkeypatch.delenv("SERVE_SUBSET", raising=False)
    else:
        monkeypatch.setenv("SERVE_SUBSET", case["raw"])
    if case["expect"] == "error":
        with pytest.raises(ValueError, match="SERVE_SUBSET"):
            Settings.from_env()
    else:
        assert Settings.from_env().serve_subset == case["expect"]


class Rows:
    def __init__(self, rows):
        self.rows = rows
        self.params = None

    def execute(self, sql, params):
        self.params = params
        return self

    def fetchall(self):
        return self.rows


@pytest.mark.parametrize("case", CASES["pick"], ids=lambda c: str(c["rows"]))
def test_pick_rule(case):
    conn = Rows([(i, f"subset{i}", f"hash{i}") for i in case["rows"]])
    if isinstance(case["expect"], int):
        assert resolve_corpus(conn, "ci").id == case["expect"]
    else:
        with pytest.raises(CorpusUnavailableError) as err:
            resolve_corpus(conn, None)
        assert err.value.reason == case["expect"]
    assert conn.params["name"] == ADAPTER_NAME


@pytest.mark.parametrize("case", CASES["answers"], ids=lambda c: c["state"])
def test_every_unservable_state_gets_the_shared_answer(case):
    """The answer table both sides keep in step: permanent -> 422 config_unavailable, no
    Retry-After; transient -> 503 not_ready, Retry-After 5. Checked through the app."""
    import time

    import numpy as np
    from fastapi.testclient import TestClient

    from rag_eval_ml.api.app import create_app
    from rag_eval_ml.embedders.registry import BGE
    from rag_eval_ml.retrieval.corpus import ServedCorpus
    from rag_eval_ml.retrieval.fts import Hit

    state = case["state"]

    class Emb:
        spec = BGE

        def embed_queries(self, texts):
            return np.zeros((len(texts), 384), dtype=np.float32)

    gate = __import__("threading").Event()

    def loader():
        if state == "model_failed":
            raise FileNotFoundError("missing")
        if state == "model_loading":
            gate.wait(5)
        return Emb()

    class Fake:
        def ping(self):
            return True

        def set_embedder(self, e):
            pass

        def served_corpus(self):
            if state.startswith("corpus_"):
                raise CorpusUnavailableError(state.removeprefix("corpus_"), "x")
            return ServedCorpus(id=1, subset="ci", corpus_hash="h")

        def search(self, query, k, question_id, config="fts", candidates=None):
            if state.startswith("corpus_"):
                raise CorpusUnavailableError(state.removeprefix("corpus_"), "x")
            if config != "fts" and not state.startswith("model_"):
                raise CorpusUnavailableError(state, "x")
            return [Hit(1, 1, 1.0, "t", "x", ["x"])], None, {"fts": 1.0}

    if CorpusUnavailableError(state.removeprefix("corpus_"), "x").permanent != case[
        "permanent"
    ] and not state.startswith("model_"):
        pytest.fail(f"{state}: permanent flag differs from the shared table")
    with TestClient(create_app(Settings.from_env(), Fake(), embedder_loader=loader)) as c:
        if state != "model_loading":
            deadline = time.monotonic() + 5
            while "model_loading" in c.get("/health").json().get("problems", []):
                assert time.monotonic() < deadline
                time.sleep(0.01)
        for config in ("fts", "dense", "hybrid"):
            r = c.post("/retrieve", json={"query": "q", "config": config})
            if config in case["applies_to"]:
                got = (r.status_code, r.json()["code"], r.headers.get("retry-after"))
                assert got == (case["status"], case["code"], case["retryAfter"]), config
            else:
                assert r.status_code == 200, config
        gate.set()
