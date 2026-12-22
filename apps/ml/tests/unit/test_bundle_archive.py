"""Release bundle refusals without a database (threat model DB-4, SQL-2; ADR-022, ADR-051).

Each test builds a small bundle in tmp_path (the real writer, or a hand-made tar for
the hostile cases), commits its sha256 into a throwaway releases dir when the case needs
a trusted bundle, and checks the refusal code. "Nothing behind": refusals before the
database never write a file (the bundle dir is listed before and after) and never touch
the connection (a connection double that fails on any use).
"""

from __future__ import annotations

import gzip
import hashlib
import io
import json
import tarfile
from pathlib import Path

import pytest

from rag_eval_ml.bundle import archive, fetch, release, sqlid
from rag_eval_ml.bundle.archive import BundleRefused, open_bundle, write_bundle
from rag_eval_ml.bundle.manifest import (
    LICENSE_NAME,
    MANIFEST_NAME,
    NOTICE_NAME,
    CorpusEntry,
    EmbeddingSetEntry,
    FileEntry,
    LicenseEntry,
    Manifest,
    ParityEntry,
    data_name,
)

H = "a" * 64
NOTICE = "Attribution ... licensed CC BY-SA 4.0 ... Modified: deduplicated\n"


def _gz(raw: bytes) -> bytes:
    buf = io.BytesIO()
    with gzip.GzipFile(filename="", mode="wb", fileobj=buf, mtime=0) as g:
        g.write(raw)
    return buf.getvalue()


def _raw(table: str) -> bytes:
    return f"1,{table}\n2,{table} again\n".encode()


def _entry(table: str, gz: bytes, raw: bytes, **over) -> FileEntry:
    fields = {
        "table": table,
        "name": data_name(table),
        "columns": ["id", "value"],
        "rows": 2,
        "bytes": len(gz),
        "sha256": hashlib.sha256(gz).hexdigest(),
        "raw_bytes": len(raw),
        "raw_sha256": hashlib.sha256(raw).hexdigest(),
    }
    fields.update(over)
    return FileEntry(**fields)


def _manifest(files: list[FileEntry]) -> Manifest:
    return Manifest(
        format="rag-eval-lab-bundle",
        format_version=1,
        created_at="2026-12-22T10:00:00+00:00",
        code_version="test",
        migration_version="20261222120000",
        postgres="17",
        pgvector="0.8.1",
        served_subset="ci",
        corpora=[CorpusEntry(id=1, subset="ci", corpus_hash=H, vectors=True)],
        embedding_set=EmbeddingSetEntry(
            id=1,
            embedder="bge-small-en-v1.5",
            embeddings_hash=H,
            question_embeddings_hash=H,
            n_vectors=2,
            n_question_vectors=2,
            m=16,
            ef_construction=64,
        ),
        parity=ParityEntry(
            run_id="00000000-0000-4000-8000-000000000000",
            config_name="dense-bge-hnsw",
            search_mode="hnsw",
            ef_search=200,
            k=10,
        ),
        runs=1,
        files=files,
        license=LicenseEntry(
            spdx="CC-BY-SA-4.0", attribution="HotpotQA", source_url="https://x", modified="dedup"
        ),
    )


def _good_parts(tmp: Path) -> tuple[Manifest, dict[str, Path]]:
    files, paths = [], {}
    for t in sqlid.TABLES:
        raw = _raw(t)
        gz = _gz(raw)
        p = tmp / data_name(t)
        p.write_bytes(gz)
        paths[t] = p
        files.append(_entry(t, gz, raw))
    return _manifest(files), paths


def _commit(releases: Path, sha: str, name: str = "bundle.tar") -> None:
    releases.mkdir(exist_ok=True)
    (releases / "r1.sha256").write_text(f"# test\n{sha}  {name}\n", encoding="utf-8")


@pytest.fixture
def good(tmp_path):
    """(bundle path, its sha256, releases dir with the sha committed, bundle dir)."""
    parts = tmp_path / "parts"
    parts.mkdir()
    manifest, paths = _good_parts(parts)
    out_dir = tmp_path / "bundles"
    out_dir.mkdir()
    out = out_dir / "bundle.tar"
    info = write_bundle(out, manifest, paths, "CC BY-SA 4.0 license\n", NOTICE)
    releases = tmp_path / "releases"
    _commit(releases, info["sha256"])
    return out, info["sha256"], releases, out_dir


def _tar(path: Path, members: list[tuple[tarfile.TarInfo, bytes | None]]) -> str:
    with tarfile.open(path, "w", format=tarfile.PAX_FORMAT) as tf:
        for info, data in members:
            tf.addfile(info, io.BytesIO(data) if data is not None else None)
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _member(name: str, data: bytes) -> tuple[tarfile.TarInfo, bytes]:
    info = tarfile.TarInfo(name)
    info.size = len(data)
    return info, data


def _hostile(tmp_path: Path, manifest: Manifest, data: dict[str, bytes], extra=(), drop=()):
    """A tar with the given manifest and members, committed. Returns (path, sha, releases)."""
    members = [
        _member(MANIFEST_NAME, archive.manifest_bytes(manifest)),
        _member(LICENSE_NAME, b"CC BY-SA 4.0\n"),
        _member(NOTICE_NAME, NOTICE.encode()),
        *[_member(data_name(t), data[t]) for t in sqlid.TABLES],
    ]
    members = [m for m in members if m[0].name not in drop] + list(extra)
    path = tmp_path / "hostile.tar"
    sha = _tar(path, members)
    releases = tmp_path / "releases"
    _commit(releases, sha)
    return path, sha, releases


def _good_data() -> tuple[list[FileEntry], dict[str, bytes]]:
    files, data = [], {}
    for t in sqlid.TABLES:
        raw = _raw(t)
        gz = _gz(raw)
        data[t] = gz
        files.append(_entry(t, gz, raw))
    return files, data


def _refused(reason: str, fn, *args, **kwargs):
    with pytest.raises(BundleRefused) as exc:
        result = fn(*args, **kwargs)
        if isinstance(result, archive.Bundle):
            with result:
                result.verify_files()
    assert exc.value.reason == reason, str(exc.value)
    return exc.value


def _listing(d: Path) -> list[str]:
    return sorted(str(p.relative_to(d)) for p in d.rglob("*"))


# --- the good case --------------------------------------------------------------------------


def test_a_committed_bundle_opens_and_every_file_verifies(good):
    path, sha, releases, _ = good
    with open_bundle(path, sha, releases) as b:
        assert b.bundle_sha256 == sha
        assert b.manifest.served_subset == "ci"
        raw = b.verify_files()
        assert raw["chunk"] == len(_raw("chunk"))
        assert b"".join(b.raw_chunks("corpus")) == _raw("corpus")
        assert "CC BY-SA 4.0" in b.notice_text
    assert path.with_name(path.name + ".sha256").read_text() == f"{sha}  {path.name}\n"


def test_the_writer_is_deterministic(tmp_path):
    parts = tmp_path / "p"
    parts.mkdir()
    manifest, paths = _good_parts(parts)
    a = write_bundle(tmp_path / "a.tar", manifest, paths, "L\n", NOTICE)
    b = write_bundle(tmp_path / "b.tar", manifest, paths, "L\n", NOTICE)
    assert a["sha256"] == b["sha256"] and a["manifest_sha256"] == b["manifest_sha256"]


# --- step 1: committed sha256, then the file's sha256, before parsing ------------------------


def test_an_uncommitted_sha256_is_refused_before_the_file_is_opened(good, tmp_path):
    _, _, releases, _ = good
    other = "b" * 64
    # The path does not even exist: the refusal comes first, not a FileNotFoundError.
    _refused("sha_not_committed", open_bundle, tmp_path / "missing.tar", other, releases)


def test_a_wrong_bundle_sha256_is_refused_before_tar_parsing(good, monkeypatch):
    path, sha, releases, bundle_dir = good
    before = _listing(bundle_dir)
    path.write_bytes(path.read_bytes() + b"\0" * 512)  # tampered after the hash was committed

    def no_parse(*a, **k):
        raise AssertionError("tarfile.open must not run before the sha256 matched")

    monkeypatch.setattr(archive.tarfile, "open", no_parse)
    _refused("bundle_sha_mismatch", open_bundle, path, sha, releases)
    assert _listing(bundle_dir) == before


def test_a_garbage_file_with_a_wrong_sha_is_a_sha_refusal_not_a_parse_error(tmp_path):
    path = tmp_path / "x.tar"
    path.write_bytes(b"this is not a tar at all")
    releases = tmp_path / "releases"
    _commit(releases, "c" * 64)
    _refused("bundle_sha_mismatch", open_bundle, path, "c" * 64, releases)


@pytest.mark.parametrize(
    "line", ["deadbeef  x.tar", f"{'A' * 64}  x.tar", f"{'a' * 64} x.tar", f"{'a' * 64}  ../x"]
)
def test_a_malformed_committed_hash_file_refuses_everything(good, line):
    path, sha, releases, _ = good
    (releases / "r2.sha256").write_text(line + "\n", encoding="utf-8")
    _refused("bad_committed_hashes", open_bundle, path, sha, releases)


def test_a_bad_sha256_argument_is_refused(good):
    path, _, releases, _ = good
    _refused("bad_sha256", open_bundle, path, "not-hex", releases)
    _refused("no_committed_hashes", open_bundle, path, H, releases / "nope")


def test_a_compressed_tar_is_not_accepted(tmp_path):
    path = tmp_path / "b.tar.gz"
    path.write_bytes(_gz(b"x" * 1024))
    sha = hashlib.sha256(path.read_bytes()).hexdigest()
    releases = tmp_path / "releases"
    _commit(releases, sha)
    _refused("not_a_tar", open_bundle, path, sha, releases)


# --- step 2: tar members ---------------------------------------------------------------------


@pytest.mark.parametrize("name", ["../evil.csv.gz", "/etc/cron.d/evil", "data/../../x"])
def test_path_traversal_is_refused_and_nothing_is_written(tmp_path, name):
    files, data = _good_data()
    before = _listing(tmp_path)
    path, sha, releases = _hostile(tmp_path, _manifest(files), data, extra=[_member(name, b"x")])
    created = {"hostile.tar", "releases", "releases/r1.sha256"}
    _refused("unsafe_member", open_bundle, path, sha, releases)
    assert set(_listing(tmp_path)) - set(before) == created


LINK_DEVICE_DIR = [tarfile.SYMTYPE, tarfile.LNKTYPE, tarfile.CHRTYPE, tarfile.DIRTYPE]


@pytest.mark.parametrize("kind", LINK_DEVICE_DIR)
def test_links_devices_and_directories_are_refused(tmp_path, kind):
    files, data = _good_data()
    info = tarfile.TarInfo("evil")
    info.type = kind
    if kind in (tarfile.SYMTYPE, tarfile.LNKTYPE):
        info.linkname = "/etc/passwd" if kind == tarfile.SYMTYPE else "manifest.json"
    path, sha, releases = _hostile(tmp_path, _manifest(files), data, extra=[(info, None)])
    _refused("unsafe_member", open_bundle, path, sha, releases)


def test_a_symlink_named_like_a_bundle_file_is_refused(tmp_path):
    files, data = _good_data()
    info = tarfile.TarInfo(LICENSE_NAME)
    info.type = tarfile.SYMTYPE
    info.linkname = "/etc/shadow"
    path, sha, releases = _hostile(
        tmp_path, _manifest(files), data, extra=[(info, None)], drop={LICENSE_NAME}
    )
    _refused("unsafe_member", open_bundle, path, sha, releases)


def test_an_unknown_table_file_is_refused(tmp_path):
    files, data = _good_data()
    path, sha, releases = _hostile(
        tmp_path, _manifest(files), data, extra=[_member("pg_authid.csv.gz", _gz(b"x"))]
    )
    _refused("unknown_member", open_bundle, path, sha, releases)


def test_a_missing_or_duplicated_member_is_refused(tmp_path):
    files, data = _good_data()
    path, sha, releases = _hostile(tmp_path, _manifest(files), data, drop={data_name("chunk")})
    _refused("missing_member", open_bundle, path, sha, releases)
    path, sha, releases = _hostile(
        tmp_path, _manifest(files), data, extra=[_member(data_name("chunk"), data["chunk"])]
    )
    _refused("duplicate_member", open_bundle, path, sha, releases)


# --- step 3: the manifest --------------------------------------------------------------------


def test_a_manifest_naming_an_unknown_table_is_refused(tmp_path):
    files, data = _good_data()
    doc = json.loads(archive.manifest_bytes(_manifest(files)))
    doc["files"][0]["table"] = "pg_authid"
    doc["files"][0]["name"] = "pg_authid.csv.gz"
    members = [
        _member(MANIFEST_NAME, json.dumps(doc).encode()),
        _member(LICENSE_NAME, b"L"),
        _member(NOTICE_NAME, NOTICE.encode()),
        *[_member(data_name(t), data[t]) for t in sqlid.TABLES],
    ]
    path = tmp_path / "m.tar"
    sha = _tar(path, members)
    _commit(tmp_path / "releases", sha)
    _refused("manifest_invalid", open_bundle, path, sha, tmp_path / "releases")


@pytest.mark.parametrize(
    "column", ['id"; DROP TABLE corpus; --', "Id", "a b", "x" * 70, "pg_catalog.pg_authid"]
)
def test_a_manifest_with_a_hostile_column_name_is_refused(tmp_path, column):
    files, data = _good_data()
    doc = json.loads(archive.manifest_bytes(_manifest(files)))
    doc["files"][2]["columns"] = ["id", column]
    members = [
        _member(MANIFEST_NAME, json.dumps(doc).encode()),
        _member(LICENSE_NAME, b"L"),
        _member(NOTICE_NAME, NOTICE.encode()),
        *[_member(data_name(t), data[t]) for t in sqlid.TABLES],
    ]
    path = tmp_path / "m.tar"
    sha = _tar(path, members)
    _commit(tmp_path / "releases", sha)
    _refused("manifest_invalid", open_bundle, path, sha, tmp_path / "releases")


def test_an_oversized_manifest_is_refused_unread(tmp_path):
    files, data = _good_data()
    big = archive.manifest_bytes(_manifest(files)) + b" " * (1024 * 1024)
    members = [
        _member(MANIFEST_NAME, big),
        _member(LICENSE_NAME, b"L"),
        _member(NOTICE_NAME, NOTICE.encode()),
        *[_member(data_name(t), data[t]) for t in sqlid.TABLES],
    ]
    path = tmp_path / "m.tar"
    sha = _tar(path, members)
    _commit(tmp_path / "releases", sha)
    _refused("member_too_large", open_bundle, path, sha, tmp_path / "releases")


def test_a_notice_without_the_cc_by_sa_attribution_is_refused(tmp_path):
    files, data = _good_data()
    members = [
        _member(MANIFEST_NAME, archive.manifest_bytes(_manifest(files))),
        _member(LICENSE_NAME, b"L"),
        _member(NOTICE_NAME, b"no license here"),
        *[_member(data_name(t), data[t]) for t in sqlid.TABLES],
    ]
    path = tmp_path / "m.tar"
    sha = _tar(path, members)
    _commit(tmp_path / "releases", sha)
    _refused("license_invalid", open_bundle, path, sha, tmp_path / "releases")


# --- step 4: each data file -------------------------------------------------------------------


def test_a_tampered_data_file_is_refused(tmp_path):
    """The manifest (trusted, committed with the tar) says one thing, the member another:
    the bundle was assembled from a different file than the one exported."""
    files, data = _good_data()
    raw = b"1,chunk_embedding\n2,chunk_embedding agaiN\n"
    data["chunk_embedding"] = _gz(raw)
    old = next(f for f in files if f.table == "chunk_embedding")
    swapped = _entry(old.table, data[old.table], raw, sha256=old.sha256, raw_sha256=old.raw_sha256)
    files = [swapped if f is old else f for f in files]
    path, sha, releases = _hostile(tmp_path, _manifest(files), data)
    _refused("file_sha_mismatch", open_bundle, path, sha, releases)


def test_a_gzip_bomb_stops_at_the_manifest_size(tmp_path):
    """64 MiB of zeros compress to ~64 KiB; the manifest says 2 KiB. Decompression stops
    one chunk past the cap: memory and disk never see the 64 MiB."""
    files, data = _good_data()
    bomb = _gz(b"\0" * (64 * 1024 * 1024))
    data["eval_result"] = bomb
    files = [f if f.table != "eval_result" else _entry(f.table, bomb, b"x" * 2048) for f in files]
    path, sha, releases = _hostile(tmp_path, _manifest(files), data)
    with open_bundle(path, sha, releases) as b:
        seen = 0
        with pytest.raises(BundleRefused) as exc:
            for chunk in b.raw_chunks("eval_result"):
                seen += len(chunk)
        assert exc.value.reason == "raw_too_large"
        assert seen <= 2048


def test_data_after_the_gzip_stream_is_refused(tmp_path):
    files, data = _good_data()
    raw = _raw("chunk")
    gz = _gz(raw) + _gz(b"smuggled\n")  # a second gzip member is not part of the file
    data["chunk"] = gz
    files = [f if f.table != "chunk" else _entry("chunk", gz, raw) for f in files]
    path, sha, releases = _hostile(tmp_path, _manifest(files), data)
    _refused("trailing_data", open_bundle, path, sha, releases)


def test_a_truncated_or_corrupt_gzip_is_refused(tmp_path):
    files, data = _good_data()
    raw = _raw("question")
    cut = _gz(raw)[:-6]
    data["question"] = cut
    files = [f if f.table != "question" else _entry("question", cut, raw) for f in files]
    path, sha, releases = _hostile(tmp_path, _manifest(files), data)
    _refused("bad_gzip", open_bundle, path, sha, releases)
    bad = b"\x1f\x8b\x08\x00" + b"\xff" * 40
    data["question"] = bad
    files = [f if f.table != "question" else _entry("question", bad, raw) for f in files]
    path, sha, releases = _hostile(tmp_path, _manifest(files), data)
    _refused("bad_gzip", open_bundle, path, sha, releases)


def test_raw_sha_is_checked_after_decompression(tmp_path):
    files, data = _good_data()
    raw = _raw("document")
    files = [
        f if f.table != "document" else _entry("document", data["document"], raw, raw_sha256=H)
        for f in files
    ]
    path, sha, releases = _hostile(tmp_path, _manifest(files), data)
    _refused("raw_sha_mismatch", open_bundle, path, sha, releases)


def test_large_raw_files_stream_in_bounded_chunks(tmp_path):
    files, data = _good_data()
    raw = b"0123456789abcdef" * (1 << 16)  # 1 MiB, highly compressible
    gz = _gz(raw)
    data["chunk"] = gz
    files = [f if f.table != "chunk" else _entry("chunk", gz, raw) for f in files]
    path, sha, releases = _hostile(tmp_path, _manifest(files), data)
    with open_bundle(path, sha, releases) as b:
        sizes = [len(c) for c in b.raw_chunks("chunk")]
    assert sum(sizes) == len(raw) and max(sizes) <= archive.RAW_CHUNK


# --- SQL-2: identifiers ------------------------------------------------------------------------


BAD_RELEASE_SCHEMAS = [
    "rag_r0",
    "rag_r01",
    "rag_r1; DROP SCHEMA rag CASCADE",
    "public",
    "pg_catalog",
    "RAG_R1",
    "rag_r1 ",
    "rag_r1234567890",
    "",
    "rag",
]


@pytest.mark.parametrize("schema", BAD_RELEASE_SCHEMAS)
def test_release_schema_names_outside_the_pattern_are_refused(schema):
    with pytest.raises(sqlid.IdentifierError):
        sqlid.check_release_schema(schema)
    with pytest.raises(sqlid.IdentifierError):
        sqlid.import_copy_sql(schema, "corpus", ["id"])


@pytest.mark.parametrize("table", ["pg_authid", "release", "request_timing", "corpus;", "Corpus"])
def test_tables_outside_the_list_are_refused(table):
    for build in (
        lambda: sqlid.import_copy_sql("rag_r1", table, ["id"]),
        lambda: sqlid.export_copy_sql(table, ["id"]),
        lambda: sqlid.export_count_sql(table),
        lambda: sqlid.count_rows_sql("rag", table),
    ):
        with pytest.raises(sqlid.IdentifierError):
            build()


@pytest.mark.parametrize("cols", [[], ["id", "id"], ['a"b'], ["a,b"], ["Id"]])
def test_hostile_column_lists_are_refused(cols):
    with pytest.raises(sqlid.IdentifierError):
        sqlid.import_copy_sql("rag_r1", "corpus", cols)


def test_valid_identifiers_are_quoted():
    q = sqlid.import_copy_sql("rag_r12", "chunk", ["id", "corpus_id"])
    text = q.as_string(None)
    assert text == 'COPY "rag_r12"."chunk" ("id", "corpus_id") FROM STDIN (FORMAT csv)'
    count = sqlid.count_rows_sql("rag", "corpus").as_string(None)
    assert count == 'SELECT count(*) FROM "rag"."corpus"'


# --- refusals leave the database untouched ------------------------------------------------------


class _NoConnection:
    def __getattr__(self, name):
        raise AssertionError(f"the database must not be touched (conn.{name})")


def test_import_refusals_happen_before_any_database_call(good):
    path, sha, releases, _ = good
    with pytest.raises(BundleRefused) as exc:
        release.import_bundle(_NoConnection(), path, "d" * 64, "tester", releases_dir=releases)
    assert exc.value.reason == "sha_not_committed"
    path.write_bytes(path.read_bytes() + b"\0" * 1024)  # tampered after commit
    with pytest.raises(BundleRefused) as exc:
        release.import_bundle(_NoConnection(), path, sha, "tester", releases_dir=releases)
    assert exc.value.reason == "bundle_sha_mismatch"


def test_import_needs_a_valid_actor(good):
    path, sha, releases, _ = good
    with pytest.raises(release.ReleaseError):
        release.import_bundle(_NoConnection(), path, sha, "hamza; rm -rf", releases_dir=releases)


# --- fetch ---------------------------------------------------------------------------------------


def test_fetch_refuses_uncommitted_hashes_and_plain_http_before_any_request(tmp_path, monkeypatch):
    releases = tmp_path / "releases"
    _commit(releases, H)

    def no_network(*a, **k):
        raise AssertionError("no request may be made")

    monkeypatch.setattr(fetch.urllib.request, "build_opener", no_network)
    with pytest.raises(BundleRefused) as exc:
        fetch.fetch_bundle("https://example.org/b.tar", "e" * 64, tmp_path, releases)
    assert exc.value.reason == "sha_not_committed"
    with pytest.raises(BundleRefused) as exc:
        fetch.fetch_bundle("http://example.org/b.tar", H, tmp_path, releases)
    assert exc.value.reason == "insecure_url"
    assert sorted(p.name for p in tmp_path.iterdir()) == ["releases"]


def test_fetch_keeps_nothing_when_the_download_does_not_match(tmp_path, monkeypatch):
    releases = tmp_path / "releases"
    _commit(releases, H)
    dest = tmp_path / "bundles"
    dest.mkdir()

    class _Resp(io.BytesIO):
        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

    class _Opener:
        def open(self, req, timeout):
            return _Resp(b"not the committed bundle")

    monkeypatch.setattr(fetch.urllib.request, "build_opener", lambda *a: _Opener())
    with pytest.raises(BundleRefused) as exc:
        fetch.fetch_bundle("https://example.org/b.tar", H, dest, releases)
    assert exc.value.reason == "bundle_sha_mismatch"
    assert list(dest.iterdir()) == []


def test_fetch_stores_a_matching_download_under_its_sha(tmp_path, monkeypatch):
    body = b"pretend bundle"
    sha = hashlib.sha256(body).hexdigest()
    releases = tmp_path / "releases"
    _commit(releases, sha)
    dest = tmp_path / "bundles"
    dest.mkdir()

    class _Resp(io.BytesIO):
        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

    class _Opener:
        def open(self, req, timeout):
            assert req.full_url == "https://example.org/b.tar"
            return _Resp(body)

    monkeypatch.setattr(fetch.urllib.request, "build_opener", lambda *a: _Opener())
    out = fetch.fetch_bundle("https://example.org/b.tar", sha, dest, releases)
    assert out["downloaded"] and (dest / f"{sha}.tar").read_bytes() == body
    again = fetch.fetch_bundle("https://example.org/b.tar", sha, dest, releases)
    assert again["downloaded"] is False
    assert [p.name for p in dest.iterdir()] == [f"{sha}.tar"]
