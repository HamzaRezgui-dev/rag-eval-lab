"""Pinned downloads (SC-4, SC-5): full commit SHAs, sha256 on every file, no pickle files,
and the downloader never keeps an unverified file."""

import hashlib
import re
from pathlib import Path

import pytest

from rag_eval_ml import hub
from rag_eval_ml.embedders.registry import REGISTRY
from rag_eval_ml.pins import ALL_REPOS, PinnedFile, PinnedRepo


@pytest.mark.parametrize("name", sorted(ALL_REPOS))
def test_every_pin_is_a_commit_sha_with_hashed_files(name):
    repo = ALL_REPOS[name]
    assert re.fullmatch(r"[0-9a-f]{40}", repo.revision)
    assert repo.files
    for f in repo.files:
        assert re.fullmatch(r"[0-9a-f]{64}", f.sha256), f.path
        assert f.size > 0
        assert not f.path.endswith((".bin", ".pt", ".pth", ".pkl", ".ckpt")), f.path


def test_torch_models_are_pinned_as_safetensors_only():
    for spec in REGISTRY.values():
        paths = {f.path for f in spec.pins.files}
        assert "model.safetensors" in paths
        assert spec.artifact in paths


def test_resolve_url_uses_the_commit_and_dataset_prefix():
    ds = ALL_REPOS["dataset"]
    url = hub.resolve_url(ds, ds.files[0])
    assert url == (
        "https://huggingface.co/datasets/hotpotqa/hotpot_qa/resolve/"
        f"{ds.revision}/distractor/validation-00000-of-00001.parquet"
    )
    m = ALL_REPOS["bge"]
    assert hub.resolve_url(m, m.file("onnx/model.onnx")).startswith(
        f"https://huggingface.co/BAAI/bge-small-en-v1.5/resolve/{m.revision}/"
    )


def test_resolve_url_refuses_a_branch_name():
    repo = PinnedRepo("a/b", "model", "main", "MIT", (PinnedFile("x", 1, "0" * 64),))
    with pytest.raises(ValueError, match="commit SHA"):
        hub.resolve_url(repo, repo.files[0])


def _repo_for(content: bytes) -> PinnedRepo:
    f = PinnedFile("dir/file.txt", len(content), hashlib.sha256(content).hexdigest())
    return PinnedRepo("org/name", "model", "a" * 40, "MIT", (f,))


def test_fetch_verifies_and_renames_atomically(tmp_path, monkeypatch):
    content = b"pinned bytes"
    repo = _repo_for(content)
    calls = []

    def fake_download(url, dest, timeout, size):
        calls.append(url)
        dest.write_bytes(content)

    monkeypatch.setattr(hub, "_download", fake_download)
    path = hub.fetch_repo(tmp_path, repo)
    assert (path / "dir/file.txt").read_bytes() == content
    assert not list(tmp_path.rglob("*.part"))
    hub.fetch_repo(tmp_path, repo)  # cached and valid: no second download
    assert len(calls) == 1


def test_fetch_rejects_a_tampered_download_and_leaves_nothing(tmp_path, monkeypatch):
    repo = _repo_for(b"expected")
    monkeypatch.setattr(
        hub, "_download", lambda url, dest, timeout, size: dest.write_bytes(b"evil!!!!")
    )
    with pytest.raises(hub.IntegrityError, match="sha256"):
        hub.fetch_repo(tmp_path, repo)
    assert not [p for p in tmp_path.rglob("*") if p.is_file()]


def test_fetch_rejects_a_wrong_size(tmp_path, monkeypatch):
    repo = _repo_for(b"expected")
    monkeypatch.setattr(
        hub, "_download", lambda url, dest, timeout, size: dest.write_bytes(b"short")
    )
    with pytest.raises(hub.IntegrityError, match="size"):
        hub.fetch_repo(tmp_path, repo)


def test_a_cached_file_that_changed_is_downloaded_again(tmp_path, monkeypatch):
    content = b"good"
    repo = _repo_for(content)
    target = hub.local_path(tmp_path, repo, repo.files[0])
    target.parent.mkdir(parents=True)
    target.write_bytes(b"bad!")  # same size, wrong hash
    monkeypatch.setattr(
        hub, "_download", lambda url, dest, timeout, size: dest.write_bytes(content)
    )
    hub.fetch_repo(tmp_path, repo)
    assert target.read_bytes() == content


def test_verified_path_refuses_missing_and_tampered_files(tmp_path):
    repo = _repo_for(b"abc")
    with pytest.raises(FileNotFoundError):
        hub.verified_path(tmp_path, repo, "dir/file.txt")
    target = hub.local_path(tmp_path, repo, repo.files[0])
    target.parent.mkdir(parents=True)
    target.write_bytes(b"abd")
    with pytest.raises(hub.IntegrityError):
        hub.verified_path(tmp_path, repo, "dir/file.txt")


# --- partial downloads, interrupted downloads, loaders (M2 test hardening) --------------


def _part_of(cache, repo):
    dest = hub.local_path(cache, repo, repo.files[0])
    return dest, dest.with_name(dest.name + ".part")


def test_a_stale_part_file_from_a_crashed_run_is_overwritten_not_trusted(tmp_path, monkeypatch):
    content = b"pinned bytes"
    repo = _repo_for(content)
    dest, part = _part_of(tmp_path, repo)
    part.parent.mkdir(parents=True)
    part.write_bytes(b"half a file from yesterday, longer than the real one")
    monkeypatch.setattr(hub, "_download", lambda url, d, timeout, size: d.write_bytes(content))
    hub.fetch_repo(tmp_path, repo)
    assert dest.read_bytes() == content
    assert not part.exists()


def test_a_correct_stale_part_never_replaces_a_bad_download(tmp_path, monkeypatch):
    """Only the bytes of *this* download are verified and renamed: a leftover .part that
    happens to hold the right content must not mask a bad download."""
    content = b"expected"
    repo = _repo_for(content)
    dest, part = _part_of(tmp_path, repo)
    part.parent.mkdir(parents=True)
    part.write_bytes(content)

    def bad_download(url, d, timeout, size):
        d.write_bytes(b"mallory!")  # same size, wrong hash

    monkeypatch.setattr(hub, "_download", bad_download)
    with pytest.raises(hub.IntegrityError, match="sha256"):
        hub.fetch_repo(tmp_path, repo)
    assert not dest.exists() and not part.exists()


def test_an_interrupted_download_leaves_neither_part_nor_target(tmp_path, monkeypatch):
    repo = _repo_for(b"0123456789")
    dest, part = _part_of(tmp_path, repo)

    def dies_halfway(url, d, timeout, size):
        d.write_bytes(b"01234")
        raise TimeoutError("read timed out")

    monkeypatch.setattr(hub, "_download", dies_halfway)
    with pytest.raises(TimeoutError):
        hub.fetch_repo(tmp_path, repo)
    assert not dest.exists() and not part.exists()


def test_a_cached_file_with_a_different_size_is_downloaded_again(tmp_path, monkeypatch):
    content = b"good"
    repo = _repo_for(content)
    dest = hub.local_path(tmp_path, repo, repo.files[0])
    dest.parent.mkdir(parents=True)
    dest.write_bytes(b"good plus an appended payload")
    calls = []
    monkeypatch.setattr(
        hub, "_download", lambda url, d, timeout, size: calls.append(url) or d.write_bytes(content)
    )
    hub.fetch_repo(tmp_path, repo)
    assert dest.read_bytes() == content and len(calls) == 1


def test_verify_repo_checks_every_file_not_only_the_first(tmp_path):
    a, b = b"first file", b"second file"
    repo = PinnedRepo(
        "org/two",
        "model",
        "b" * 40,
        "MIT",
        (
            PinnedFile("a.json", len(a), hashlib.sha256(a).hexdigest()),
            PinnedFile("sub/b.json", len(b), hashlib.sha256(b).hexdigest()),
        ),
    )
    for f, data in zip(repo.files, (a, b), strict=True):
        p = hub.local_path(tmp_path, repo, f)
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(data)
    assert hub.verify_repo(tmp_path, repo) == hub.repo_dir(tmp_path, repo)
    hub.local_path(tmp_path, repo, repo.files[1]).write_bytes(b"second fill")  # same size
    with pytest.raises(hub.IntegrityError, match=r"b\.json"):
        hub.verify_repo(tmp_path, repo)


def test_only_pinned_paths_can_be_resolved():
    with pytest.raises(KeyError, match="not pinned"):
        hub.verified_path(Path("/nonexistent"), ALL_REPOS["bge"], "pytorch_model.bin")


def _plant(cache, repo, content=b"tampered"):
    """Write every pinned file of a repo with wrong bytes (as a tampered cache would)."""
    for f in repo.files:
        p = hub.local_path(cache, repo, f)
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(content)


def test_token_counter_refuses_a_tampered_tokenizer(tmp_path):
    from rag_eval_ml.tokens import TokenCounter

    with pytest.raises(FileNotFoundError):
        TokenCounter(tmp_path)
    for name in ("bge", "granite", "gen-tokenizer"):
        _plant(tmp_path, ALL_REPOS[name])
    with pytest.raises(hub.IntegrityError):
        TokenCounter(tmp_path)


def test_onnx_embedder_never_opens_an_unverified_model(tmp_path, monkeypatch):
    import onnxruntime

    from rag_eval_ml.embedders.onnx_embedder import OnnxEmbedder
    from rag_eval_ml.embedders.registry import BGE

    opened = []
    monkeypatch.setattr(onnxruntime, "InferenceSession", lambda *a, **k: opened.append(a))
    with pytest.raises(FileNotFoundError):
        OnnxEmbedder(tmp_path, BGE)
    _plant(tmp_path, BGE.pins)
    with pytest.raises(hub.IntegrityError, match=r"model\.onnx"):
        OnnxEmbedder(tmp_path, BGE)
    assert opened == []


# --- review fixes: size cap, Content-Length, unpinned files in a snapshot -----------------


class _FakeResponse:
    def __init__(self, body: bytes, length: str | None):
        self._body = body
        self._pos = 0
        self.headers = {} if length is None else {"Content-Length": length}
        self.read_sizes: list[int] = []

    def read(self, n: int) -> bytes:
        self.read_sizes.append(n)
        chunk = self._body[self._pos : self._pos + n]
        self._pos += len(chunk)
        return chunk

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


def _serve(monkeypatch, body: bytes, length: str | None):
    resp = _FakeResponse(body, length)
    monkeypatch.setattr(hub.urllib.request, "urlopen", lambda req, timeout: resp)
    return resp


def test_download_refuses_a_content_length_that_differs_from_the_pin(tmp_path, monkeypatch):
    repo = _repo_for(b"12345678")
    resp = _serve(monkeypatch, b"12345678" * 1000, length="8000")
    with pytest.raises(hub.IntegrityError, match="Content-Length"):
        hub.fetch_repo(tmp_path, repo)
    assert resp.read_sizes == []  # refused before reading the body
    assert not [p for p in tmp_path.rglob("*") if p.is_file()]


def test_download_stops_one_byte_past_the_pinned_size(tmp_path, monkeypatch):
    """No Content-Length (chunked): the body is read in bounded steps and refused as soon
    as it exceeds the pin, so a huge response cannot fill the disk."""
    repo = _repo_for(b"12345678")
    resp = _serve(monkeypatch, b"x" * 10_000_000, length=None)
    with pytest.raises(hub.IntegrityError, match="larger than the pinned"):
        hub.fetch_repo(tmp_path, repo)
    assert sum(resp.read_sizes) <= 8 + 1 + 8  # never asked for more than size + 1
    assert not [p for p in tmp_path.rglob("*") if p.is_file()]


def test_download_of_the_exact_bytes_succeeds(tmp_path, monkeypatch):
    repo = _repo_for(b"12345678")
    _serve(monkeypatch, b"12345678", length="8")
    path = hub.fetch_repo(tmp_path, repo)
    assert (path / "dir/file.txt").read_bytes() == b"12345678"
    assert not list(tmp_path.rglob("*.part"))


def test_verify_repo_refuses_an_unpinned_file_in_the_snapshot(tmp_path, monkeypatch):
    content = b"pinned bytes"
    repo = _repo_for(content)
    monkeypatch.setattr(hub, "_download", lambda url, d, timeout, size: d.write_bytes(content))
    root = hub.fetch_repo(tmp_path, repo)
    assert hub.verify_repo(tmp_path, repo) == root
    (root / "pytorch_model.bin").write_bytes(b"pickle")  # planted next to the pinned files
    with pytest.raises(hub.IntegrityError, match="not in the pins"):
        hub.verify_repo(tmp_path, repo)
    assert hub.verify_repo(tmp_path, repo, strict=False) == root
    (root / "pytorch_model.bin").unlink()
    (root / "dir" / "file.txt.abc123.part").write_bytes(b"in flight")  # ignored
    assert hub.verify_repo(tmp_path, repo) == root


def test_fetched_files_are_readable_by_other_users(tmp_path, monkeypatch):
    """The cache is filled by `fetch` (uid 10001) and read by ml-cli (host uid): a 0600
    file from mkstemp broke every load after the unique-temp-file change."""
    import stat

    content = b"pinned bytes"
    repo = _repo_for(content)
    monkeypatch.setattr(hub, "_download", lambda url, d, timeout, size: d.write_bytes(content))
    path = hub.local_path(tmp_path, repo, repo.files[0])
    hub.fetch_repo(tmp_path, repo)
    assert stat.S_IMODE(path.stat().st_mode) == 0o644
    path.chmod(0o600)  # cached by the broken version
    hub.fetch_repo(tmp_path, repo)
    assert stat.S_IMODE(path.stat().st_mode) == 0o644


def test_a_valid_cached_file_of_another_user_is_used_if_readable(tmp_path, monkeypatch):
    content = b"pinned bytes"
    repo = _repo_for(content)
    monkeypatch.setattr(hub, "_download", lambda url, d, timeout, size: d.write_bytes(content))
    path = hub.local_path(tmp_path, repo, repo.files[0])
    hub.fetch_repo(tmp_path, repo)

    def not_owner(p, mode):
        raise PermissionError("Operation not permitted")

    monkeypatch.setattr(hub, "_chmod", not_owner)
    hub.fetch_repo(tmp_path, repo)  # 0644 already: fine, no download, no error
    path.chmod(0o600)
    with pytest.raises(PermissionError, match="re-run `ml fetch` as the user"):
        hub.fetch_repo(tmp_path, repo)


# --- M4: the generator GGUF (SC-13) ------------------------------------------------------


def test_the_generator_gguf_is_pinned_as_checked_on_the_hub():
    """Values from the Hub API at the commit (2026-12-10); a re-pin must change them all."""
    from rag_eval_ml.pins import GEN_GGUF_FILE, GRANITE_GEN_GGUF

    assert ALL_REPOS["gen"] is GRANITE_GEN_GGUF
    assert GRANITE_GEN_GGUF.repo == "ibm-granite/granite-4.0-micro-GGUF"
    assert GRANITE_GEN_GGUF.revision == "55cded3dcb8ab9f0fdd5373f4e960ffb7fda1c61"
    assert GRANITE_GEN_GGUF.license_spdx == "Apache-2.0"
    f = GRANITE_GEN_GGUF.file(GEN_GGUF_FILE)
    assert (f.size, f.sha256) == (
        2_099_502_528,
        "97c417dcc0534b0737c74016fb2af083cb17c3b51eaac621192d23961b7024eb",
    )
    assert [x.path for x in GRANITE_GEN_GGUF.files] == [GEN_GGUF_FILE]


def test_fetch_all_never_downloads_the_gguf_and_gen_downloads_only_it(tmp_path, monkeypatch):
    """`fetch` (default `all`) fills the `models` volume; the 2.1 GB GGUF goes to its own
    `gguf` volume through `fetch --what gen` (llm-init) and nowhere else."""
    from rag_eval_ml import cli

    fetched: list[str] = []
    monkeypatch.setattr(hub, "fetch_repo", lambda cache, repo: fetched.append(repo.repo) or cache)
    monkeypatch.setenv("MODELS_DIR", str(tmp_path))
    assert cli.main(["fetch"]) == 0
    assert "ibm-granite/granite-4.0-micro-GGUF" not in fetched
    assert len(fetched) == len(ALL_REPOS) - 1
    fetched.clear()
    assert cli.main(["fetch", "--what", "gen"]) == 0
    assert fetched == ["ibm-granite/granite-4.0-micro-GGUF"]
    assert cli.fetch_names(["all", "bge", "gen"]) == [*cli.fetch_names(["all"]), "gen"]


def test_llm_init_refuses_a_tampered_gguf_and_leaves_no_file(tmp_path, monkeypatch):
    """`fetch --what gen` with a download that does not match the pin raises (non-zero
    exit of the one-shot, so llm never starts) and leaves nothing at the final path, nor
    a .part file. Same path for a tampered file already in the volume: re-downloaded."""
    from rag_eval_ml import cli, pins

    good = b"gguf bytes"
    small = PinnedRepo(
        pins.GRANITE_GEN_GGUF.repo,
        "model",
        pins.GRANITE_GEN_GGUF.revision,
        "Apache-2.0",
        (PinnedFile(pins.GEN_GGUF_FILE, len(good), hashlib.sha256(good).hexdigest()),),
    )
    monkeypatch.setitem(pins.ALL_REPOS, "gen", small)
    monkeypatch.setenv("MODELS_DIR", str(tmp_path))
    monkeypatch.setattr(
        hub, "_download", lambda url, d, timeout, size: d.write_bytes(b"evil gguf!")
    )
    with pytest.raises(hub.IntegrityError):
        cli.main(["fetch", "--what", "gen"])
    assert not [p for p in tmp_path.rglob("*") if p.is_file()]
    target = hub.local_path(tmp_path, small, small.files[0])
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(b"tampered!!")  # same size, wrong sha, already in the volume
    monkeypatch.setattr(hub, "_download", lambda url, d, timeout, size: d.write_bytes(good))
    assert cli.main(["fetch", "--what", "gen"]) == 0
    assert target.read_bytes() == good
