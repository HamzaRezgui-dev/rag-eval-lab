"""M3 ml-serve behavior around the query model and the served corpus: health stays 503
until the model is loaded, dense/hybrid answer 503 `not_ready` meanwhile, a failed load
never takes fts down, and the config and timings reach the retriever and back."""

import threading
import time

import numpy as np
import pytest
from fastapi.testclient import TestClient

from rag_eval_ml.api import app as app_module
from rag_eval_ml.api.app import WARMUP_QUERIES, create_app, warm_up_dense
from rag_eval_ml.config import Settings
from rag_eval_ml.embedders.registry import BGE
from rag_eval_ml.retrieval.corpus import CorpusUnavailableError, ServedCorpus
from rag_eval_ml.retrieval.fts import Hit


class FakeEmbedder:
    spec = BGE
    threads = 1

    def __init__(self):
        self.queries = []

    def embed_queries(self, texts):
        self.queries.append(list(texts))
        return np.ones((len(texts), 384), dtype=np.float32)


class Fake:
    def __init__(self, corpus_exc=None):
        self.embedder = None
        self.calls = []
        self.corpus_exc = corpus_exc

    def ping(self):
        return True

    def served_corpus(self):
        if self.corpus_exc:
            raise self.corpus_exc
        return ServedCorpus(id=3, subset="dev2000", corpus_hash="h")

    def set_embedder(self, embedder):
        self.embedder = embedder

    def search(self, query, k, question_id, config="fts", candidates=None):
        self.calls.append((config, k, candidates))
        if self.corpus_exc:
            raise self.corpus_exc
        hits = [Hit(chunk_id=1, rank=1, score=0.03, title="T", text="x", sentences=["x"])]
        timings = {"fts": 1.0}
        if config == "dense":
            timings = {"embed": 2.0, "dense": 1.0}
        if config == "hybrid":
            timings = {"embed": 2.0, "fts": 1.0, "dense": 1.0, "fuse": 0.5}
        return hits, None, timings


def wait_for(cond, timeout=5.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if cond():
            return True
        time.sleep(0.01)
    return False


def test_health_is_503_until_the_model_is_loaded_then_200():
    gate = threading.Event()
    emb = FakeEmbedder()

    def loader():
        gate.wait(5)
        return emb

    fake = Fake()
    with TestClient(create_app(Settings.from_env(), fake, embedder_loader=loader)) as c:
        r = c.get("/health")
        assert r.status_code == 503
        assert r.json()["problems"] == ["model_loading"]
        assert r.json()["modelsLoaded"] == []
        d = c.post("/retrieve", json={"query": "q", "config": "dense"})
        assert d.status_code == 503 and d.json()["code"] == "not_ready"
        assert d.headers["retry-after"] == "5"
        # fts does not wait for the model
        assert c.post("/retrieve", json={"query": "q", "config": "fts"}).status_code == 200
        gate.set()
        assert wait_for(lambda: c.get("/health").status_code == 200)
        body = c.get("/health").json()
        assert body["modelsLoaded"] == ["bge-small-en-v1.5"]
        assert body["corpus"] == "dev2000"
        assert fake.embedder is emb
        assert emb.queries == [["warm up"]]  # warmed up once before reporting ready
        assert c.post("/retrieve", json={"query": "q", "config": "dense"}).status_code == 200


def test_a_failed_model_load_reports_failed_and_keeps_fts_serving():
    def loader():
        raise FileNotFoundError("/cache/BAAI/... missing: run `ml fetch` first")

    with TestClient(create_app(Settings.from_env(), Fake(), embedder_loader=loader)) as c:
        assert wait_for(lambda: "model_failed" in c.get("/health").json().get("problems", []))
        assert c.get("/health").status_code == 503
        for config in ("dense", "hybrid"):
            r = c.post("/retrieve", json={"query": "q", "config": config})
            # the loader never retries: permanent, so no Retry-After (not 503 not_ready)
            assert r.status_code == 422 and r.json()["code"] == "config_unavailable"
            assert "retry-after" not in r.headers
        assert c.post("/retrieve", json={"query": "q", "config": "fts"}).status_code == 200


@pytest.fixture
def ready():
    fake = Fake()
    app = create_app(Settings.from_env(), fake, embedder_loader=FakeEmbedder)
    with TestClient(app) as c:
        assert wait_for(lambda: c.get("/health").status_code == 200)
        yield c, fake


@pytest.mark.parametrize(
    ("config", "keys"),
    [
        ("fts", {"fts", "total"}),
        ("dense", {"embed", "dense", "total"}),
        ("hybrid", {"embed", "fts", "dense", "fuse", "total"}),
    ],
)
def test_each_live_config_reaches_the_retriever_with_its_timings(ready, config, keys):
    c, fake = ready
    r = c.post("/retrieve", json={"query": "q", "config": config, "k": 5})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["config"] == config and set(body["timingsMs"]) == keys
    assert fake.calls[-1] == (config, 5, None)


@pytest.mark.parametrize("config", ["fts", "dense", "hybrid"])
def test_candidates_is_not_part_of_the_live_api(ready, config):
    """The evaluated config is what is served (ADR-037): no request-time override of the
    hybrid candidate depth. The field is unknown, so the fixed 422 invalid_request."""
    c, _ = ready
    r = c.post("/retrieve", json={"query": "q", "config": config, "k": 5, "candidates": 30})
    assert r.status_code == 422
    assert r.json() == {"code": "invalid_request", "message": "Request validation failed."}


@pytest.mark.parametrize(
    ("reason", "status", "code"),
    [("none", 503, "not_ready"), ("ambiguous", 422, "config_unavailable")],
)
def test_no_servable_corpus_is_answered_and_named_in_health(reason, status, code):
    fake = Fake(corpus_exc=CorpusUnavailableError(reason, "details for the log"))
    with TestClient(create_app(Settings.from_env(), fake, embedder_loader=None)) as c:
        r = c.post("/retrieve", json={"query": "q", "config": "fts"})
        assert r.status_code == status and r.json()["code"] == code
        assert ("retry-after" in r.headers) is (status == 503)
        assert "details" not in r.text
        h = c.get("/health")
        assert h.status_code == 503 and h.json()["problems"] == [f"corpus_{reason}"]


def test_offline_configs_stay_offline_with_a_model_loaded(ready):
    c, _ = ready
    for config in ("hybrid_rerank", "dense:granite"):
        r = c.post("/retrieve", json={"query": "q", "config": config})
        assert r.status_code == 422 and r.json()["code"] == "config_offline_only"


# --- per-config states: permanent (operator must act) vs transient --------------------


class StateFake(Fake):
    """config_states() and search() agree on one dense/hybrid state."""

    def __init__(self, dense_state="ready"):
        super().__init__()
        self.dense_state = dense_state

    def config_states(self):
        return {"fts": "ready", "dense": self.dense_state, "hybrid": self.dense_state}

    def search(self, query, k, question_id, config="fts", candidates=None):
        if config != "fts" and self.dense_state != "ready":
            raise CorpusUnavailableError(self.dense_state, "details for the log")
        return super().search(query, k, question_id, config, candidates)


def ready_client(fake):
    c = TestClient(create_app(Settings.from_env(), fake, embedder_loader=FakeEmbedder))
    c.__enter__()
    assert wait_for(lambda: "model_loading" not in c.get("/health").json().get("problems", []))
    return c


@pytest.mark.parametrize("st", ["no_vectors", "no_index", "shared_index"])
def test_a_permanent_state_is_a_non_retryable_422_and_degrades_health(st):
    c = ready_client(StateFake(st))
    try:
        for config in ("dense", "hybrid"):
            r = c.post("/retrieve", json={"query": "q", "config": config})
            assert r.status_code == 422
            assert r.json() == {
                "code": "config_unavailable",
                "message": "This config cannot be served by this deployment.",
            }
            assert "retry-after" not in r.headers
        assert c.post("/retrieve", json={"query": "q", "config": "fts"}).status_code == 200
        h = c.get("/health")
        body = h.json()
        assert h.status_code == 503 and body["status"] == "degraded"
        assert body["problems"] == [f"dense_{st}", f"hybrid_{st}"]
        assert body["configs"]["dense"]["state"] == st
        assert body["configs"]["fts"]["state"] == "ready"
    finally:
        c.__exit__(None, None, None)


def test_vectors_still_being_built_are_a_retryable_503():
    c = ready_client(StateFake("embedding"))
    try:
        r = c.post("/retrieve", json={"query": "q", "config": "dense"})
        assert r.status_code == 503 and r.json()["code"] == "not_ready"
        assert r.headers["retry-after"] == "5"
        assert c.get("/health").json()["problems"] == ["dense_embedding", "hybrid_embedding"]
    finally:
        c.__exit__(None, None, None)


def test_all_ready_reports_every_config_ready_and_ok():
    c = ready_client(StateFake("ready"))
    try:
        body = c.get("/health").json()
        assert body["status"] == "ok" and "problems" not in body
        assert {k: v["state"] for k, v in body["configs"].items()} == {
            "fts": "ready",
            "dense": "ready",
            "hybrid": "ready",
        }
    finally:
        c.__exit__(None, None, None)


def test_model_states_show_per_config_without_double_counting():
    gate = threading.Event()

    def loader():
        gate.wait(5)
        return FakeEmbedder()

    with TestClient(create_app(Settings.from_env(), StateFake(), embedder_loader=loader)) as c:
        body = c.get("/health").json()
        assert body["problems"] == ["model_loading"]
        assert body["configs"]["dense"]["state"] == "model_loading"
        assert body["configs"]["fts"]["state"] == "ready"
        gate.set()
    # fts-only deployment: dense/hybrid are off, which is not a problem
    with TestClient(create_app(Settings.from_env(), StateFake(), embedder_loader=None)) as c:
        body = c.get("/health").json()
        assert body["status"] == "ok"
        assert body["configs"]["dense"]["state"] == body["configs"]["hybrid"]["state"] == "off"


class SlowDense(Fake):
    """Dense searches wait for `gate` (the warm-up holding readiness back)."""

    def __init__(self):
        super().__init__()
        self.gate = threading.Event()

    def search(self, query, k, question_id, config="fts", candidates=None):
        if config == "dense":
            self.gate.wait(5)
        return super().search(query, k, question_id, config, candidates)


def test_health_stays_503_until_the_dense_warm_up_has_run():
    fake = SlowDense()
    with TestClient(create_app(Settings.from_env(), fake, embedder_loader=FakeEmbedder)) as c:
        # model loaded, warm-up running: still model_loading, dense refused, fts served
        assert wait_for(lambda: fake.embedder is not None)
        body = c.get("/health").json()
        assert c.get("/health").status_code == 503 and body["problems"] == ["model_loading"]
        d = c.post("/retrieve", json={"query": "q", "config": "dense"})
        assert d.status_code == 503 and d.json()["code"] == "not_ready"
        assert c.post("/retrieve", json={"query": "q", "config": "fts"}).status_code == 200
        fake.gate.set()
        assert wait_for(lambda: c.get("/health").status_code == 200)
    warm = [call for call in fake.calls if call[0] == "dense"]
    assert warm == [("dense", 3, None)] * len(WARMUP_QUERIES)


def test_warm_up_logs_counts_and_times_never_the_queries(caplog):
    caplog.set_level("INFO", logger="rag_eval_ml.api")
    result = warm_up_dense(Fake())
    assert result["event"] == "dense_warmed"
    assert result["queries"] == len(WARMUP_QUERIES) == 8
    assert len(result["query_ms"]) == 8
    logged = caplog.text
    assert '"event": "dense_warmed"' in logged
    assert not any(q in logged for q in WARMUP_QUERIES)


def test_warm_up_stops_at_the_first_error_and_never_blocks_readiness():
    fake = StateFake("no_vectors")
    result = warm_up_dense(fake)
    assert result["event"] == "dense_warmup_skipped"
    assert result["reason"] == "CorpusUnavailableError" and result["queries"] == 0
    # the model still becomes ready; the corpus state is what health reports
    c = ready_client(StateFake("no_vectors"))
    try:
        body = c.get("/health").json()
        assert "model_loading" not in body.get("problems", [])
        assert body["configs"]["dense"]["state"] == "no_vectors"
    finally:
        c.__exit__(None, None, None)


def test_warm_up_stops_at_its_time_budget(monkeypatch):
    monkeypatch.setattr(app_module, "WARMUP_BUDGET_S", -1.0)
    result = warm_up_dense(Fake())
    assert result["event"] == "dense_warmup_skipped" and result["reason"] == "budget"
    assert result["queries"] == 0
