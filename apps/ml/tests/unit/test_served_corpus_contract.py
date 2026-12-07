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
