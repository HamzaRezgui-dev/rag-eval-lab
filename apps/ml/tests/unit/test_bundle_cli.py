"""Exit codes of `ml bundle ...` (N3, ADR-051 amendment 2026-12-24): exit 1 means a
verification failed and nothing else; every failure ends in one JSON line on stderr.
No database: failures that need one are in tests/integration/test_bundle_roundtrip.py."""

from __future__ import annotations

import http.client
import json
import urllib.error

import psycopg
import pytest

from rag_eval_ml import cli
from rag_eval_ml.bundle.archive import BundleRefused
from rag_eval_ml.bundle.export import ExportError
from rag_eval_ml.bundle.release import ReleaseError
from rag_eval_ml.bundle.verify import VerificationError

SHA = "a" * 64


@pytest.mark.parametrize(
    ("exc", "code", "key", "value"),
    [
        (VerificationError("x"), 1, "error", "verification"),
        (psycopg.errors.ForeignKeyViolation("x"), 1, "error", "verification"),
        (psycopg.errors.BadCopyFileFormat("x"), 1, "error", "verification"),
        (BundleRefused("too_large", "x"), 2, "refused", "too_large"),
        (ReleaseError("x"), 3, "error", "release"),
        (FileNotFoundError("x"), 4, "error", "io"),
        (urllib.error.URLError("x"), 4, "error", "io"),
        (http.client.IncompleteRead(b""), 4, "error", "io"),
        (psycopg.OperationalError("two\nlines"), 4, "error", "database"),
        (psycopg.errors.InsufficientPrivilege("x"), 4, "error", "database"),
        (psycopg.errors.InvalidParameterValue("x"), 4, "error", "database"),
        (ExportError("x"), 5, "error", "export"),
    ],
)
def test_each_failure_has_its_code_and_one_json_line(capsys, exc, code, key, value):
    def fails():
        raise exc

    assert cli._bundle_call(fails) == code
    out = capsys.readouterr()
    assert out.out == ""
    (line,) = out.err.splitlines()
    assert json.loads(line)[key] == value


def test_a_bug_keeps_its_traceback_but_is_not_a_failed_verification(capsys):
    def bug():
        raise KeyError("boom")

    assert cli._bundle_call(bug) == 70
    lines = capsys.readouterr().err.splitlines()
    assert lines[0].startswith("Traceback")
    assert json.loads(lines[-1])["error"] == "internal"


@pytest.fixture
def no_database(monkeypatch, tmp_path):
    (tmp_path / "r1.sha256").write_text(f"{SHA}  r1.tar\n")
    monkeypatch.setenv("RELEASES_DIR", str(tmp_path))
    monkeypatch.setenv("PGHOST", "127.0.0.1")
    monkeypatch.setenv("PGPORT", "1")  # nothing listens there
    return tmp_path


def test_an_unreachable_database_exits_4(no_database, capsys):
    assert cli.main(["bundle", "status"]) == 4
    assert json.loads(capsys.readouterr().err)["error"] == "database"


def test_a_missing_bundle_file_exits_4(no_database, monkeypatch, capsys):
    class Conn:
        def __enter__(self):
            return self

        def __exit__(self, *_):
            return None

    monkeypatch.setattr(cli, "_connect", lambda autocommit: Conn())
    missing = no_database / "missing.tar"
    assert cli.main(["bundle", "import", str(missing), SHA, "--by", "pytest"]) == 4
    err = json.loads(capsys.readouterr().err)
    assert err["error"] == "io" and str(missing) in err["message"]


def test_rollback_needs_an_explicit_target(capsys):
    with pytest.raises(SystemExit) as exc:
        cli.main(["bundle", "rollback", "--by", "pytest"])
    assert exc.value.code == 2 and "--to" in capsys.readouterr().err
