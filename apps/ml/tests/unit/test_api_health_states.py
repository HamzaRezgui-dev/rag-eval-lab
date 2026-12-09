"""ml-serve's per-config state machine (M3 test pass): every state maps to one HTTP answer
(code, Retry-After) and one /health entry, and states change while the process runs,
without a restart (an operator embeds, indexes or ingests; the next request sees it).

Retry rule (lessons.md, "not ready that can never become ready"): a 503 with Retry-After
promises that waiting helps; a state only an operator can clear is a 422 without it."""

import threading

import pytest
from fastapi.testclient import TestClient

from rag_eval_ml.api.app import create_app
from rag_eval_ml.config import Settings
from rag_eval_ml.retrieval.corpus import CorpusUnavailableError, ServedCorpus
from rag_eval_ml.retrieval.pg import DatabaseUnavailableError

from .test_api_live_dense import FakeEmbedder, StateFake, wait_for

Q = {"query": "who directed alien resurrection", "config": "dense"}


class MutableFake(StateFake):
    """One shared state for /health and /retrieve that a test changes mid-session, like
    an operator running `embed`, `index` or a second ingest against the live database."""

    def __init__(self, dense_state="ready", corpus_reason=None, db_ok=True):
        super().__init__(dense_state)
        self.corpus_reason = corpus_reason
        self.db_ok = db_ok

    def ping(self):
        return self.db_ok

    def served_corpus(self):
        if self.corpus_reason:
            raise CorpusUnavailableError(self.corpus_reason, "log only")
        return ServedCorpus(id=3, subset="ci", corpus_hash="h")

    def config_states(self):
        if not self.db_ok:
            raise DatabaseUnavailableError
        if self.corpus_reason:
            return dict.fromkeys(("fts", "dense", "hybrid"), f"corpus_{self.corpus_reason}")
        return super().config_states()

    def search(self, query, k, question_id, config="fts", candidates=None):
        if not self.db_ok:
            raise DatabaseUnavailableError
        if self.corpus_reason:
            raise CorpusUnavailableError(self.corpus_reason, "log only")
        return super().search(query, k, question_id, config, candidates)


@pytest.fixture
def live():
    fake = MutableFake(dense_state="embedding")
    app = create_app(Settings.from_env(), fake, embedder_loader=FakeEmbedder)
    with TestClient(app) as c:
        assert wait_for(lambda: "model_loading" not in c.get("/health").json()["problems"])
        yield c, fake


def answer(c, config="dense"):
    r = c.post("/retrieve", json={**Q, "config": config})
    return r.status_code, r.json().get("code"), r.headers.get("retry-after")


# --- the state table ------------------------------------------------------------------


@pytest.mark.parametrize(
    ("dense_state", "expected"),
    [
        ("ready", (200, None, None)),
        ("embedding", (503, "not_ready", "5")),
        ("no_vectors", (422, "config_unavailable", None)),
        ("no_index", (422, "config_unavailable", None)),
        ("shared_index", (422, "config_unavailable", None)),
    ],
)
def test_each_dense_state_has_one_http_answer_for_dense_and_hybrid(live, dense_state, expected):
    c, fake = live
    fake.dense_state = dense_state
    assert answer(c, "dense") == expected
    assert answer(c, "hybrid") == expected
    assert answer(c, "fts")[0] == 200  # fts never depends on vectors
    h = c.get("/health")
    states = {k: v["state"] for k, v in h.json()["configs"].items()}
    assert states == {"fts": "ready", "dense": dense_state, "hybrid": dense_state}
    assert h.status_code == (200 if dense_state == "ready" else 503)


@pytest.mark.parametrize(
    ("reason", "expected"),
    [
        ("none", (503, "not_ready", "5")),  # an ingest may be running: retryable
        ("ambiguous", (422, "config_unavailable", None)),  # misconfiguration: permanent
    ],
)
def test_no_single_corpus_answers_every_config_alike_and_is_listed_once(live, reason, expected):
    c, fake = live
    fake.corpus_reason = reason
    for config in ("fts", "dense", "hybrid"):
        assert answer(c, config) == expected
    body = c.get("/health").json()
    # one problem, not one per config (corpus_* states are already covered by it)
    assert body["problems"] == [f"corpus_{reason}"]
    assert body["corpus"] is None
    assert {v["state"] for v in body["configs"].values()} == {f"corpus_{reason}"}


def test_database_down_is_503_db_unavailable_and_health_names_db(live):
    c, fake = live
    fake.db_ok = False
    assert answer(c, "fts") == (503, "db_unavailable", "5")
    assert answer(c, "dense") == (503, "db_unavailable", "5")
    h = c.get("/health")
    assert h.status_code == 503
    assert h.json()["db"] is False and h.json()["problems"] == ["db"]
    # no per-config state is claimed while the database cannot be asked
    assert all("state" not in v for v in h.json().get("configs", {}).values())


# --- transitions while running ----------------------------------------------------------


def test_embedding_then_ready_without_a_restart(live):
    """`ml embed` finishes and builds the index while ml-serve runs: the next /health and
    the next request see it. Nothing is cached between requests."""
    c, fake = live
    assert answer(c) == (503, "not_ready", "5")
    assert c.get("/health").json()["problems"] == ["dense_embedding", "hybrid_embedding"]
    fake.dense_state = "ready"
    assert answer(c) == (200, None, None)
    h = c.get("/health")
    assert h.status_code == 200 and h.json()["status"] == "ok" and "problems" not in h.json()


def test_ready_then_shared_index_then_ready_again(live):
    """A second corpus gets bge vectors (shared HNSW index): dense becomes a non-retryable
    422 at once; deleting that set makes it ready again, still without a restart."""
    c, fake = live
    fake.dense_state = "ready"
    assert answer(c)[0] == 200
    fake.dense_state = "shared_index"
    assert answer(c) == (422, "config_unavailable", None)
    assert c.get("/health").json()["problems"] == ["dense_shared_index", "hybrid_shared_index"]
    fake.dense_state = "ready"
    assert answer(c)[0] == 200


def test_corpus_appears_after_start(live):
    """Started before any ingest (corpus_none), then the ingest commits."""
    c, fake = live
    fake.dense_state = "ready"
    fake.corpus_reason = "none"
    assert c.get("/health").status_code == 503
    fake.corpus_reason = None
    assert wait_for(lambda: c.get("/health").status_code == 200)
    assert c.get("/health").json()["corpus"] == "ci"


def test_database_back_after_an_outage(live):
    c, fake = live
    fake.dense_state = "ready"
    fake.db_ok = False
    assert c.get("/health").status_code == 503
    fake.db_ok = True
    h = c.get("/health")
    assert h.status_code == 200 and h.json()["db"] is True
    assert answer(c)[0] == 200


def test_model_loading_then_ready_while_vectors_are_ready():
    gate = threading.Event()

    def loader():
        gate.wait(5)
        return FakeEmbedder()

    fake = MutableFake(dense_state="ready")
    with TestClient(create_app(Settings.from_env(), fake, embedder_loader=loader)) as c:
        assert answer(c) == (503, "not_ready", "5")
        body = c.get("/health").json()
        assert body["configs"]["dense"]["state"] == "model_loading"
        assert body["problems"] == ["model_loading"]  # not also dense_model_loading
        gate.set()
        assert wait_for(lambda: c.get("/health").status_code == 200)
        assert answer(c)[0] == 200


# --- health never raises ------------------------------------------------------------------


def test_unexpected_errors_in_the_state_checks_degrade_health_instead_of_500():
    class Broken(MutableFake):
        def served_corpus(self):
            raise RuntimeError("bug")

        def config_states(self):
            raise RuntimeError("bug")

    with TestClient(create_app(Settings.from_env(), Broken(), embedder_loader=None)) as c:
        h = c.get("/health")
        assert h.status_code == 503
        assert "corpus_unknown" in h.json()["problems"]
        assert "fts_unknown" in h.json()["problems"]
        assert "bug" not in h.text


# --- formerly a known gap: a failed model load is now permanent (422) -----------------------


def test_a_failed_model_load_is_not_a_retryable_answer():
    def loader():
        raise FileNotFoundError("model files missing")

    with TestClient(create_app(Settings.from_env(), MutableFake(), embedder_loader=loader)) as c:
        if not wait_for(lambda: "model_failed" in c.get("/health").json().get("problems", [])):
            pytest.fail("precondition: the model load did not fail")
        assert c.get("/health").json()["configs"]["dense"]["state"] == "model_failed"
        status, code, retry_after = answer(c)
        assert retry_after is None, f"{status} {code} promises a retry that cannot help"
        assert (status, code) == (422, "config_unavailable")
        assert answer(c, "hybrid") == (422, "config_unavailable", None)
        body = c.get("/health").json()
        assert body["status"] == "degraded"
        assert {"model_failed", "dense_model_failed", "hybrid_model_failed"} <= set(
            body["problems"]
        )
