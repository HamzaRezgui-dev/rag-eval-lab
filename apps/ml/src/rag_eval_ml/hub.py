"""Download pinned files from the Hugging Face Hub, anonymously, and verify them.

Layout: <cache>/<repo>/<revision>/<path>. A download goes to `<file>.part`, is checked
against the pinned size and sha256, then renamed atomically (ADR-025 pattern). A file
already present is re-verified, never trusted by name. No token, no hosted inference:
plain HTTPS GETs on the `resolve/<commit>` URLs (stdlib only, so the same code runs in
the serving image).
"""

from __future__ import annotations

import hashlib
import logging
import os
import re
import stat
import tempfile
import urllib.request
from pathlib import Path

from rag_eval_ml.pins import PinnedFile, PinnedRepo

log = logging.getLogger("rag_eval_ml.hub")

HUB = "https://huggingface.co"
_SHA_RE = re.compile(r"^[0-9a-f]{40}$")
_USER_AGENT = "rag-eval-lab-fetch/1"  # generic client name, no personal data


class IntegrityError(Exception):
    """A file does not match its pinned size or sha256."""


def default_cache_dir() -> Path:
    return Path(os.environ.get("MODELS_DIR", "/cache"))


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for block in iter(lambda: fh.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def resolve_url(repo: PinnedRepo, f: PinnedFile) -> str:
    if not _SHA_RE.match(repo.revision):
        raise ValueError(f"{repo.repo}: revision must be a full commit SHA, got {repo.revision!r}")
    prefix = "datasets/" if repo.repo_type == "dataset" else ""
    return f"{HUB}/{prefix}{repo.repo}/resolve/{repo.revision}/{f.path}"


def local_path(cache: Path, repo: PinnedRepo, f: PinnedFile | str) -> Path:
    rel = f.path if isinstance(f, PinnedFile) else f
    return cache / repo.repo / repo.revision / rel


def repo_dir(cache: Path, repo: PinnedRepo) -> Path:
    return cache / repo.repo / repo.revision


def verify(path: Path, f: PinnedFile) -> None:
    size = path.stat().st_size
    if size != f.size:
        raise IntegrityError(f"{path}: size {size} != pinned {f.size}")
    actual = sha256_file(path)
    if actual != f.sha256:
        raise IntegrityError(f"{path}: sha256 {actual} != pinned {f.sha256}")


def verified_path(cache: Path, repo: PinnedRepo, path: str) -> Path:
    """Path of a pinned file after checking it; raises if missing or tampered."""
    f = repo.file(path)
    p = local_path(cache, repo, f)
    if not p.exists():
        raise FileNotFoundError(f"{p} missing: run `ml fetch` first")
    verify(p, f)
    return p


def verify_repo(cache: Path, repo: PinnedRepo, strict: bool = True) -> Path:
    """Verify every pinned file of a snapshot. strict (default): also refuse any file in
    the snapshot directory that is not pinned (a planted `pytorch_model.bin` or
    `modules.json` override would otherwise be picked up by a loader that reads the
    whole directory). In-flight `*.part` files are ignored."""
    for f in repo.files:
        verified_path(cache, repo, f.path)
    root = repo_dir(cache, repo)
    if strict:
        pinned = {f.path for f in repo.files}
        extra = sorted(
            p.relative_to(root).as_posix()
            for p in root.rglob("*")
            if p.is_file()
            and not p.name.endswith(".part")
            and p.relative_to(root).as_posix() not in pinned
        )
        if extra:
            raise IntegrityError(f"{root}: files not in the pins: {extra}")
    return root


def _download(url: str, dest: Path, timeout: float, size: int) -> None:
    """Stream at most size + 1 bytes: a response that announces or sends more (or less,
    by Content-Length) than the pinned size is refused before it can fill the disk."""
    req = urllib.request.Request(url, headers={"User-Agent": _USER_AGENT})  # noqa: S310 (https URL built from pins)
    with urllib.request.urlopen(req, timeout=timeout) as resp, dest.open("wb") as out:  # noqa: S310
        announced = resp.headers.get("Content-Length")
        if announced is not None and announced.isdigit() and int(announced) != size:
            raise IntegrityError(f"{url}: Content-Length {announced} != pinned size {size}")
        written = 0
        while chunk := resp.read(min(1 << 20, size + 1 - written)):
            written += len(chunk)
            if written > size:
                raise IntegrityError(f"{url}: response larger than the pinned {size} bytes")
            out.write(chunk)
        out.flush()
        os.fsync(out.fileno())


_chmod = os.chmod  # indirection so a test can simulate a file owned by another uid


def _make_readable(path: Path) -> None:
    """mkstemp creates files 0600. The cache is written by `fetch` and read by other
    users (ml-cli runs as the host uid), so pinned files are world-readable, never
    writable by others (lessons.md: the first run after this change failed with
    PermissionError)."""
    try:
        _chmod(path, 0o644)
    except PermissionError:
        # Owned by another uid (e.g. fetched by the fetch container, re-checked from the
        # host). Fine if it is already readable by everyone; otherwise say what to do.
        mode = stat.S_IMODE(path.stat().st_mode)
        if mode & 0o444 != 0o444:
            raise PermissionError(
                f"{path} has mode {mode:o} and belongs to another user, so it cannot be made "
                "readable (0644); re-run `ml fetch` as the user that owns the cache"
            ) from None


def fetch_file(cache: Path, repo: PinnedRepo, f: PinnedFile, timeout: float = 60.0) -> Path:
    dest = local_path(cache, repo, f)
    if dest.exists():
        try:
            verify(dest, f)
            _make_readable(dest)
            return dest
        except IntegrityError:
            log.warning("re-downloading %s: cached copy does not match its pin", f.path)
            dest.unlink()
    dest.parent.mkdir(parents=True, exist_ok=True)
    legacy = dest.with_name(dest.name + ".part")  # fixed name used before: never trusted
    if legacy.exists():
        legacy.unlink()
    # Unique temp name in the same directory: two concurrent fetches never share a file,
    # and the rename stays atomic (same filesystem).
    fd, tmp_name = tempfile.mkstemp(dir=dest.parent, prefix=dest.name + ".", suffix=".part")
    os.close(fd)
    part = Path(tmp_name)
    try:
        _download(resolve_url(repo, f), part, timeout, f.size)
        verify(part, f)
        _make_readable(part)
        part.replace(dest)
    finally:
        if part.exists():
            part.unlink()
    log.info("fetched %s/%s (%d bytes, sha256 ok)", repo.repo, f.path, f.size)
    return dest


def fetch_repo(cache: Path, repo: PinnedRepo) -> Path:
    for f in repo.files:
        fetch_file(cache, repo, f)
    return repo_dir(cache, repo)
