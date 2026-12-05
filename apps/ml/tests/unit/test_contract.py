"""ml side of the api <-> ml-serve contract (fixtures in tests/contract, also read by the
api's Jest suite). A field rename in ml-serve breaks this file; a rename in api breaks
apps/api/src/search/contract.spec.ts."""

import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from rag_eval_ml.api.app import create_app
from rag_eval_ml.config import Settings
from rag_eval_ml.retrieval.fts import Hit
from rag_eval_ml.retrieval.pg import DatabaseUnavailableError, QueryTimeoutError
from rag_eval_ml.text import normalize_query

CONTRACT = Path(__file__).resolve().parents[1] / "contract"


def load(name):
    return json.loads((CONTRACT / name).read_text(encoding="utf-8"))


REQUEST = load("retrieve_request.json")
RESPONSE = load("retrieve_response.json")
ERRORS = load("error_codes.json")


class ContractRetriever:
    """Returns exactly the hits and gold of the response fixture."""

    def __init__(self, exc=None):
        self.exc = exc
        self.calls = []

    def ping(self):
        return True

    def search(self, query, k, question_id):
        self.calls.append((query, k, question_id))
        if self.exc:
            raise self.exc
        hits = [
            Hit(
                chunk_id=r["chunkId"],
                rank=r["rank"],
                score=r["score"],
                title=r["title"],
                text=r["text"],
                sentences=r["sentences"],
            )
            for r in RESPONSE["results"]
        ]
        gold = {
            r["chunkId"]: r["gold"]["sentIds"] for r in RESPONSE["results"] if r["gold"]["isGold"]
        }
        return hits, gold, {"fts": RESPONSE["timingsMs"]["fts"]}


def client(retriever):
    return TestClient(create_app(Settings.from_env(), retriever=retriever))


def test_request_fixture_is_accepted_and_every_field_reaches_the_retriever():
    fake = ContractRetriever()
    with client(fake) as c:
        r = c.post("/retrieve", json=REQUEST)
    assert r.status_code == 200, r.text
    assert fake.calls == [(REQUEST["query"], REQUEST["k"], REQUEST["questionId"])]


def test_response_matches_the_fixture_field_for_field():
    with client(ContractRetriever()) as c:
        body = c.post("/retrieve", json=REQUEST).json()
    assert set(body["timingsMs"]) == set(RESPONSE["timingsMs"])
    assert isinstance(body["timingsMs"]["total"], float)
    body["timingsMs"]["total"] = RESPONSE["timingsMs"]["total"]
    assert body == RESPONSE


@pytest.mark.parametrize(
    ("payload", "code"),
    [
        ({**REQUEST, "config": "hybrid_rerank"}, "config_offline_only"),
        ({**REQUEST, "config": "dense"}, "config_unavailable"),
        ({**REQUEST, "query": "\U0001f600" * 200}, "query_too_long"),
    ],
)
def test_every_422_code_api_passes_through_is_produced_here(payload, code):
    assert code in ERRORS["passThrough422"]
    with client(ContractRetriever()) as c:
        r = c.post("/retrieve", json=payload)
    assert r.status_code == 422 and r.json()["code"] == code


def test_contract_lists_exactly_the_422_codes_ml_can_produce():
    assert sorted(ERRORS["passThrough422"]) == [
        "config_offline_only",
        "config_unavailable",
        "query_too_long",
    ]


@pytest.mark.parametrize(
    ("exc", "code"),
    [(DatabaseUnavailableError(), "db_unavailable"), (QueryTimeoutError(), "timeout")],
)
def test_503_codes_carry_retry_after(exc, code):
    assert code in ERRORS["retryable503"]
    with client(ContractRetriever(exc=exc)) as c:
        r = c.post("/retrieve", json=REQUEST)
    assert r.status_code == 503 and r.json()["code"] == code
    assert int(r.headers["retry-after"]) >= 1


@pytest.mark.parametrize("case", load("normalization.json"), ids=lambda c: repr(c["input"]))
def test_normalization_cases(case):
    assert normalize_query(case["input"]) == case["expected"]
