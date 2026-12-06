"""S1 / PRIV-1: request input never reaches the logs, even when a handler raises with the
input in its exception message. Runs a real uvicorn server (TestClient bypasses the
uvicorn error logging that leaked tracebacks)."""

import json
import logging
import socket
import threading
import time
import urllib.error
import urllib.request

import uvicorn

from rag_eval_ml.api.app import create_app
from rag_eval_ml.config import Settings

MARKER = "MARKER-7f3a secret question"


class Boom:
    def search(self, query, k, question_id, config="fts", candidates=None):
        raise ValueError(f"bad input near {query!r}")

    def ping(self):
        return True

    def served_corpus(self):
        from rag_eval_ml.retrieval.corpus import ServedCorpus

        return ServedCorpus(id=1, subset="ci", corpus_hash=None)

    def set_embedder(self, embedder):
        pass


class Collect(logging.Handler):
    def __init__(self):
        super().__init__(level=logging.DEBUG)
        self.formatter = logging.Formatter("%(name)s %(levelname)s %(message)s")
        self.lines: list[str] = []

    def emit(self, record):
        self.lines.append(self.format(record))  # includes exc_info tracebacks


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def test_exception_messages_with_input_are_not_logged():
    handler = Collect()
    root = logging.getLogger()
    old_level = root.level
    root.addHandler(handler)
    root.setLevel(logging.DEBUG)
    port = _free_port()
    server = uvicorn.Server(
        uvicorn.Config(
            create_app(Settings.from_env(), Boom()),
            host="127.0.0.1",
            port=port,
            access_log=False,
            log_config=None,
        )
    )
    t = threading.Thread(target=server.run, daemon=True)
    t.start()
    try:
        deadline = time.monotonic() + 10
        while not server.started and time.monotonic() < deadline:
            time.sleep(0.05)
        assert server.started
        req = urllib.request.Request(
            f"http://127.0.0.1:{port}/retrieve",
            data=json.dumps({"query": MARKER, "config": "fts"}).encode(),
            headers={"content-type": "application/json"},
        )
        try:
            urllib.request.urlopen(req, timeout=5)  # noqa: S310 (fixed http URL)
            raise AssertionError("expected a 500")
        except urllib.error.HTTPError as err:
            assert err.code == 500
            body = err.read().decode()
        assert json.loads(body) == {"code": "internal_error", "message": "Internal error."}
        time.sleep(0.2)
    finally:
        server.should_exit = True
        t.join(5)
        root.removeHandler(handler)
        root.setLevel(old_level)
    logged = "\n".join(handler.lines)
    assert '"type": "ValueError"' in logged  # the error itself is recorded
    assert "MARKER-7f3a" not in logged
    assert "Traceback" not in logged
