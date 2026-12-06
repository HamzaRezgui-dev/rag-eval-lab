from dataclasses import replace

import pytest
from fastapi.testclient import TestClient

from rag_eval_ml.api.app import create_app
from rag_eval_ml.config import Settings
from rag_eval_ml.retrieval.corpus import ServedCorpus
from rag_eval_ml.retrieval.fts import Hit
from rag_eval_ml.retrieval.pg import DatabaseUnavailableError

QID = "5adde3a45542997545bbbdc2"


class FakeRetriever:
    def __init__(self, db_ok=True, raise_exc=None, corpus_exc=None):
        self.db_ok = db_ok
        self.raise_exc = raise_exc
        self.corpus_exc = corpus_exc
        self.calls = []
        self.configs = []
        self.embedder = None

    def ping(self):
        return self.db_ok

    def served_corpus(self):
        if self.corpus_exc:
            raise self.corpus_exc
        return ServedCorpus(id=1, subset="ci", corpus_hash="h")

    def set_embedder(self, embedder):
        self.embedder = embedder

    def search(self, query, k, question_id, config="fts", candidates=None):
        self.calls.append((query, k, question_id))
        self.configs.append((config, candidates))
        if self.raise_exc:
            raise self.raise_exc
        hits = [
            Hit(chunk_id=7, rank=1, score=0.5, title="Delmer Daves", text="t", sentences=["t"]),
            Hit(chunk_id=3, rank=2, score=0.2, title="Other", text="u", sentences=["u"]),
        ][:k]
        gold = {7: [0]} if question_id else None
        return hits, gold, {"fts": 1.0}


@pytest.fixture
def fake():
    return FakeRetriever()


@pytest.fixture
def client(fake):
    with TestClient(create_app(Settings.from_env(), retriever=fake)) as c:
        yield c


def test_retrieve_returns_ranked_results_with_license(client):
    r = client.post("/retrieve", json={"query": "Delmer Daves director", "config": "fts", "k": 2})
    assert r.status_code == 200
    body = r.json()
    assert [x["chunkId"] for x in body["results"]] == [7, 3]
    assert "gold" not in body["results"][0]
    assert body["license"]["spdx"] == "CC-BY-SA-4.0"
    assert set(body["timingsMs"]) == {"fts", "total"}


def test_retrieve_with_question_id_marks_gold(client):
    r = client.post("/retrieve", json={"query": "q?", "config": "fts", "questionId": QID})
    results = r.json()["results"]
    assert results[0]["gold"] == {"isGold": True, "sentIds": [0]}
    assert results[1]["gold"] == {"isGold": False, "sentIds": []}


def test_query_is_normalized_before_retrieval(client, fake):
    client.post("/retrieve", json={"query": " a\x00b \n c ", "config": "fts"})
    assert fake.calls[-1][0] == "ab c"


@pytest.mark.parametrize(
    "payload",
    [
        {"query": "x", "config": "fts", "k": 21},
        {"query": "x", "config": "fts", "k": 0},
        {"query": "x", "config": "bm25"},
        {"query": "", "config": "fts"},
        {"query": "x", "config": "fts", "candidates": 101},
        {"query": "x", "config": "fts", "questionId": "../../etc"},
        {"query": "x", "config": "fts", "unknown": 1},
    ],
)
def test_invalid_requests_get_422_without_echoing_input(client, payload):
    r = client.post("/retrieve", json=payload)
    assert r.status_code == 422
    assert r.json() == {"code": "invalid_request", "message": "Request validation failed."}


def test_secret_marker_is_not_echoed_in_errors(client):
    r = client.post("/retrieve", json={"query": "MARKER-123", "config": "fts", "k": 99})
    assert "MARKER-123" not in r.text


def test_too_long_query_after_normalization(client):
    r = client.post("/retrieve", json={"query": "😀" * 200, "config": "fts"})
    assert r.status_code == 422 and r.json()["code"] == "query_too_long"


@pytest.mark.parametrize(
    ("config", "code"),
    [
        # dense and hybrid are live from M3, but this app runs without a model (fts-only)
        ("dense", "config_unavailable"),
        ("hybrid", "config_unavailable"),
        ("hybrid_rerank", "config_offline_only"),
        ("dense:granite", "config_offline_only"),
    ],
)
def test_non_live_configs(client, config, code):
    r = client.post("/retrieve", json={"query": "x", "config": config})
    assert r.status_code == 422 and r.json()["code"] == code


def test_docs_and_openapi_are_disabled(client):
    for path in ("/docs", "/redoc", "/openapi.json"):
        assert client.get(path).status_code == 404


def test_health_reports_db_state():
    with TestClient(create_app(Settings.from_env(), retriever=FakeRetriever(db_ok=False))) as c:
        r = c.get("/health")
        assert r.status_code == 503 and r.json()["db"] is False
        assert c.get("/health/live").status_code == 200
    with TestClient(create_app(Settings.from_env(), retriever=FakeRetriever())) as c:
        assert c.get("/health").json() == {
            "status": "ok",
            "modelsLoaded": [],
            "db": True,
            "corpus": "ci",
        }


def test_db_unavailable_maps_to_503_with_retry_after():
    fake = FakeRetriever(raise_exc=DatabaseUnavailableError())
    with TestClient(create_app(Settings.from_env(), retriever=fake)) as c:
        r = c.post("/retrieve", json={"query": "x", "config": "fts"})
        assert r.status_code == 503 and r.headers["retry-after"] == "5"


def test_unexpected_errors_are_generic_500():
    fake = FakeRetriever(raise_exc=RuntimeError("SELECT secret FROM somewhere"))
    with TestClient(
        create_app(Settings.from_env(), retriever=fake), raise_server_exceptions=False
    ) as c:
        r = c.post("/retrieve", json={"query": "x", "config": "fts"})
        assert r.status_code == 500
        assert r.json() == {"code": "internal_error", "message": "Internal error."}


def test_lane_busy_maps_to_503_with_retry_after():
    import threading

    started, release = threading.Event(), threading.Event()

    class Blocking(FakeRetriever):
        def search(self, query, k, question_id, config="fts", candidates=None):
            started.set()
            release.wait(5)
            return super().search(query, k, question_id)

    settings = replace(Settings.from_env(), lane_max_waiting=0, lane_max_wait_s=0.05)
    with TestClient(create_app(settings, retriever=Blocking())) as c:
        first = {}
        t = threading.Thread(
            target=lambda: first.update(r=c.post("/retrieve", json={"query": "x", "config": "fts"}))
        )
        t.start()
        assert started.wait(5)
        r = c.post("/retrieve", json={"query": "y", "config": "fts"})
        release.set()
        t.join(5)
        assert r.status_code == 503
        assert r.json()["code"] == "busy" and r.headers["retry-after"] == "1"
        assert first["r"].status_code == 200


# --- Failure lanes, health semantics and error shapes (added by the M1 test pass) -----


def test_query_timeout_maps_to_503_timeout_with_retry_after():
    from rag_eval_ml.retrieval.pg import QueryTimeoutError

    with TestClient(
        create_app(Settings.from_env(), retriever=FakeRetriever(raise_exc=QueryTimeoutError()))
    ) as c:
        r = c.post("/retrieve", json={"query": "x", "config": "fts"})
    assert r.status_code == 503
    assert r.json() == {"code": "timeout", "message": "Retrieval timed out."}
    assert r.headers["retry-after"] == "1"


def test_health_is_degraded_not_500_when_ping_raises():
    class Exploding(FakeRetriever):
        def ping(self):
            raise RuntimeError("connection string with password=hunter2")

    with TestClient(create_app(Settings.from_env(), retriever=Exploding())) as c:
        r = c.get("/health")
        assert r.status_code == 503
        assert r.json() == {
            "status": "degraded",
            "modelsLoaded": [],
            "db": False,
            "corpus": None,
            "problems": ["db"],
        }
        assert "hunter2" not in r.text
        # Liveness never depends on the database.
        assert c.get("/health/live").json() == {"status": "ok"}


def test_unknown_question_id_marks_nothing_gold_but_still_adds_gold_flags():
    class NoGold(FakeRetriever):
        def search(self, query, k, question_id, config="fts", candidates=None):
            hits, _, t = super().search(query, k, None)
            return hits, {}, t

    with TestClient(create_app(Settings.from_env(), retriever=NoGold())) as c:
        r = c.post("/retrieve", json={"query": "x", "config": "fts", "questionId": "0" * 24})
    assert [x["gold"] for x in r.json()["results"]] == [
        {"isGold": False, "sentIds": []},
        {"isGold": False, "sentIds": []},
    ]


def test_k_and_question_id_are_passed_to_the_retriever(client, fake):
    client.post("/retrieve", json={"query": "q", "config": "fts", "k": 1, "questionId": QID})
    assert fake.calls[-1] == ("q", 1, QID)


@pytest.mark.parametrize(
    "payload",
    [
        {"query": "x" * 1001, "config": "fts"},
        {"query": "x", "config": "fts", "questionId": "5ADDE3A45542997545BBBDC2"},
        {"query": "x", "config": "fts", "rerankTopN": 51},
        {"config": "fts"},
        {"query": None, "config": "fts"},
    ],
)
def test_more_invalid_requests_get_the_fixed_422(client, payload):
    r = client.post("/retrieve", json=payload)
    assert r.status_code == 422
    assert r.json() == {"code": "invalid_request", "message": "Request validation failed."}


def test_malformed_json_gets_the_fixed_422(client):
    r = client.post(
        "/retrieve", content=b'{"query": "MARKER-json', headers={"content-type": "application/json"}
    )
    assert r.status_code == 422 and "MARKER" not in r.text
    assert r.json()["code"] == "invalid_request"


def test_whitespace_only_query_returns_empty_results_without_db_work(client, fake):
    r = client.post("/retrieve", json={"query": "\x00 \t", "config": "fts"})
    assert r.status_code == 200
    # Normalized to "", which fts_search turns into [] before touching SQL.
    assert fake.calls[-1][0] == ""


def test_request_id_is_echoed_and_capped_at_64_chars(client):
    r = client.post(
        "/retrieve", json={"query": "x", "config": "fts"}, headers={"x-request-id": "a" * 100}
    )
    assert r.headers["x-request-id"] == "a" * 64
    r = client.post("/retrieve", json={"query": "x", "config": "fts"})
    assert len(r.headers["x-request-id"]) == 36  # generated UUID


@pytest.mark.parametrize(("method", "path"), [("GET", "/nope"), ("GET", "/retrieve")])
def test_unknown_routes_and_methods_use_the_fixed_error_shape(client, method, path):
    r = client.request(method, path)
    assert set(r.json()) == {"code", "message"}
    assert r.json()["code"] == {404: "not_found", 405: "method_not_allowed"}[r.status_code]


def test_unknown_routes_do_not_leak_internals(client):
    for method, path in [("GET", "/nope"), ("GET", "/retrieve"), ("DELETE", "/health")]:
        r = client.request(method, path)
        assert r.status_code in (404, 405)
        assert "Traceback" not in r.text and "rag_eval_ml" not in r.text
