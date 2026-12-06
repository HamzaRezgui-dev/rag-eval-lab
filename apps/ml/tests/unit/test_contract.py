"""ml side of the api <-> ml-serve contract (fixtures in tests/contract, also read by the
api's Jest suite). A field rename in ml-serve breaks this file; a rename in api breaks
apps/api/src/search/contract.spec.ts."""

import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from rag_eval_ml.api.app import create_app
from rag_eval_ml.config import Settings
from rag_eval_ml.retrieval.corpus import ServedCorpus
from rag_eval_ml.retrieval.fts import Hit
from rag_eval_ml.retrieval.pg import DatabaseUnavailableError, QueryTimeoutError
from rag_eval_ml.text import normalize_query

CONTRACT = Path(__file__).resolve().parents[1] / "contract"


def load(name):
    return json.loads((CONTRACT / name).read_text(encoding="utf-8"))


REQUEST = load("retrieve_request.json")
RESPONSE = load("retrieve_response.json")
HYBRID = load("retrieve_response_hybrid.json")
ERRORS = load("error_codes.json")


class ContractRetriever:
    """Returns exactly the hits and gold of the response fixture."""

    def __init__(self, exc=None):
        self.exc = exc
        self.calls = []

    def ping(self):
        return True

    def served_corpus(self):
        return ServedCorpus(id=1, subset="ci", corpus_hash=None)

    def set_embedder(self, embedder):
        pass

    def search(self, query, k, question_id, config="fts", candidates=None):
        self.calls.append((query, k, question_id))
        if self.exc:
            raise self.exc
        fixture = HYBRID if config == "hybrid" else RESPONSE
        hits = [
            Hit(
                chunk_id=r["chunkId"],
                rank=r["rank"],
                score=r["score"],
                title=r["title"],
                text=r["text"],
                sentences=r["sentences"],
            )
            for r in fixture["results"]
        ]
        gold = {
            r["chunkId"]: r["gold"]["sentIds"] for r in fixture["results"] if r["gold"]["isGold"]
        }
        timings = {k: v for k, v in fixture["timingsMs"].items() if k != "total"}
        return hits, gold, timings


def client(retriever, embedder_loader=None):
    return TestClient(
        create_app(Settings.from_env(), retriever=retriever, embedder_loader=embedder_loader)
    )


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


class _Embedder:
    def __init__(self):
        from rag_eval_ml.embedders.registry import BGE

        self.spec = BGE

    def embed_queries(self, texts):
        import numpy as np

        return np.zeros((len(texts), 384), dtype=np.float32)


def test_hybrid_response_matches_its_fixture_field_for_field():
    import time

    with client(ContractRetriever(), embedder_loader=_Embedder) as c:
        deadline = time.monotonic() + 5
        while c.get("/health").status_code != 200 and time.monotonic() < deadline:
            time.sleep(0.01)
        body = c.post("/retrieve", json={**REQUEST, "config": "hybrid"}).json()
    assert set(body["timingsMs"]) == {"embed", "fts", "dense", "fuse", "total"}
    body["timingsMs"]["total"] = HYBRID["timingsMs"]["total"]
    assert body == HYBRID


def test_hybrid_fixture_has_the_same_shape_as_the_fts_fixture():
    assert set(HYBRID) == set(RESPONSE)
    assert {k for r in HYBRID["results"] for k in r} == {k for r in RESPONSE["results"] for k in r}


def test_not_ready_is_a_retryable_503_with_retry_after():
    from rag_eval_ml.retrieval.corpus import CorpusUnavailableError

    assert "not_ready" in ERRORS["retryable503"]
    with client(ContractRetriever(exc=CorpusUnavailableError("none", "x"))) as c:
        r = c.post("/retrieve", json=REQUEST)
    assert r.status_code == 503 and r.json()["code"] == "not_ready"
    assert int(r.headers["retry-after"]) >= 1
