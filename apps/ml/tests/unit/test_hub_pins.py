"""Pinned downloads (SC-4, SC-5): full commit SHAs, sha256 on every file, no pickle files,
and the downloader never keeps an unverified file."""

import hashlib
import re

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

    def fake_download(url, dest, timeout):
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
    monkeypatch.setattr(hub, "_download", lambda url, dest, timeout: dest.write_bytes(b"evil!!!!"))
    with pytest.raises(hub.IntegrityError, match="sha256"):
        hub.fetch_repo(tmp_path, repo)
    assert not [p for p in tmp_path.rglob("*") if p.is_file()]


def test_fetch_rejects_a_wrong_size(tmp_path, monkeypatch):
    repo = _repo_for(b"expected")
    monkeypatch.setattr(hub, "_download", lambda url, dest, timeout: dest.write_bytes(b"short"))
    with pytest.raises(hub.IntegrityError, match="size"):
        hub.fetch_repo(tmp_path, repo)


def test_a_cached_file_that_changed_is_downloaded_again(tmp_path, monkeypatch):
    content = b"good"
    repo = _repo_for(content)
    target = hub.local_path(tmp_path, repo, repo.files[0])
    target.parent.mkdir(parents=True)
    target.write_bytes(b"bad!")  # same size, wrong hash
    monkeypatch.setattr(hub, "_download", lambda url, dest, timeout: dest.write_bytes(content))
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
