"""Release bundle files: one uncompressed tar of gzip members (threat model DB-4).

Layout: `manifest.json`, `LICENSE`, `NOTICE`, and one `<table>.csv.gz` per bundle table
(client-side `COPY ... TO STDOUT (FORMAT csv)` output, gzip, mtime 0, no file name).

Reading, in this order, and nothing is parsed before the first step passed:
1. The sha256 given on the command line must be one committed to the repository
   (`releases/*.sha256`, baked into the image as RELEASES_DIR), and the sha256 of the
   file, streamed through ONE open file descriptor (the same one the tar is read from
   later), must equal it. Size above MAX_BUNDLE_BYTES is refused before hashing.
2. The tar is opened from that descriptor (plain tar only, no compression layer). Every
   member must pass tarfile.data_filter (no absolute paths, no `..`, no links or device
   files), be a regular file with an allowlisted name (one per known table, plus the
   three metadata files), appear once, and stay under its size cap. Nothing is ever
   extracted to disk: members are streamed with extractfile().
3. manifest.json (at most 1 MiB) is validated strictly (manifest.Manifest), and each
   member's size must equal the manifest's.
4. Every data member is streamed once: its gzip sha256 and size must match the
   manifest, decompression is capped at the manifest's raw_bytes (a gzip bomb stops at
   the cap, not at the disk), trailing data after the gzip stream is refused, and the
   decompressed sha256 must match. The importer streams it a second time into COPY and
   repeats the same checks, so a file changed in between still fails before commit.
"""

from __future__ import annotations

import hashlib
import io
import json
import os
import re
import tarfile
import zlib
from collections.abc import Iterator
from datetime import datetime
from pathlib import Path
from typing import BinaryIO

from pydantic import ValidationError

from rag_eval_ml.bundle.manifest import (
    ALLOWED_MEMBERS,
    LICENSE_NAME,
    MANIFEST_NAME,
    MAX_BUNDLE_BYTES,
    MAX_MANIFEST_BYTES,
    MAX_TEXT_BYTES,
    NOTICE_NAME,
    Manifest,
    data_name,
)
from rag_eval_ml.bundle.sqlid import TABLES

READ_BLOCK = 1 << 20
RAW_CHUNK = 1 << 18
_SHA_LINE = re.compile(r"^([0-9a-f]{64})  ([A-Za-z0-9._-]{1,128})$")
_HEX64 = re.compile(r"^[0-9a-f]{64}$")
# data_filter needs a destination to judge paths against; nothing is written there.
_FILTER_ROOT = "/nonexistent-bundle-root"


class BundleRefused(Exception):  # noqa: N818 (a refusal, not an error in our code)
    """The bundle is refused; `reason` is a stable code for logs and tests."""

    def __init__(self, reason: str, message: str):
        super().__init__(f"{reason}: {message}")
        self.reason = reason


def default_releases_dir() -> Path:
    return Path(os.environ.get("RELEASES_DIR", "/app/releases"))


def read_committed_hashes(releases_dir: Path) -> dict[str, str]:
    """sha256 -> committed file name, from every `*.sha256` file (sha256sum format:
    `<64 hex>  <file name>`; blank lines and `#` comments allowed). One malformed line
    refuses the whole set: a typo must not silently change what is trusted."""
    if not releases_dir.is_dir():
        raise BundleRefused("no_committed_hashes", f"{releases_dir} is not a directory")
    out: dict[str, str] = {}
    for path in sorted(releases_dir.glob("*.sha256")):
        for n, line in enumerate(path.read_text(encoding="utf-8").splitlines(), start=1):
            if not line.strip() or line.lstrip().startswith("#"):
                continue
            m = _SHA_LINE.fullmatch(line)
            if m is None:
                raise BundleRefused("bad_committed_hashes", f"{path.name}:{n} is malformed")
            out[m.group(1)] = path.name
    return out


def check_committed(sha256: str, releases_dir: Path) -> str:
    """The committed file that lists this sha256; refuses an uncommitted value."""
    if not isinstance(sha256, str) or not _HEX64.fullmatch(sha256):
        raise BundleRefused("bad_sha256", "the sha256 must be 64 lower-case hex characters")
    committed = read_committed_hashes(releases_dir)
    if sha256 not in committed:
        raise BundleRefused(
            "sha_not_committed",
            f"{sha256} is not in {releases_dir}/*.sha256 (commit it first, ADR-022)",
        )
    return committed[sha256]


def sha256_stream(fh: BinaryIO, limit: int) -> tuple[str, int]:
    h = hashlib.sha256()
    n = 0
    while block := fh.read(READ_BLOCK):
        n += len(block)
        if n > limit:
            raise BundleRefused("too_large", f"more than {limit} bytes")
        h.update(block)
    return h.hexdigest(), n


class Bundle:
    """A bundle whose sha256 matched a committed value; built by open_bundle()."""

    def __init__(
        self,
        fh: BinaryIO,
        tar: tarfile.TarFile,
        members: dict[str, tarfile.TarInfo],
        manifest: Manifest,
        manifest_sha256: str,
        bundle_sha256: str,
        license_text: str,
        notice_text: str,
    ):
        self._fh = fh
        self._tar = tar
        self._members = members
        self.manifest = manifest
        self.manifest_sha256 = manifest_sha256
        self.bundle_sha256 = bundle_sha256
        self.license_text = license_text
        self.notice_text = notice_text

    def close(self) -> None:
        self._tar.close()
        self._fh.close()

    def __enter__(self) -> Bundle:
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()

    def raw_chunks(self, table: str) -> Iterator[bytes]:
        """Decompressed CSV of one table, in chunks, with every check of step 4. Raises
        BundleRefused (after yielding some data, so a caller loading it must roll back)."""
        entry = self.manifest.file(table)
        src = self._tar.extractfile(self._members[entry.name])
        if src is None:  # not a regular file; open_bundle already refused that
            raise BundleRefused("unsafe_member", entry.name)
        d = zlib.decompressobj(wbits=16 + zlib.MAX_WBITS)  # gzip framing only
        gz_hash, raw_hash = hashlib.sha256(), hashlib.sha256()
        gz_n = raw_n = 0
        try:
            while block := src.read(READ_BLOCK):
                gz_n += len(block)
                if gz_n > entry.bytes:
                    raise BundleRefused("file_size_mismatch", f"{entry.name} is larger")
                gz_hash.update(block)
                data = block
                while True:
                    if d.eof:
                        if data or d.unused_data:
                            raise BundleRefused("trailing_data", f"{entry.name}: data after gzip")
                        break
                    out = d.decompress(data, RAW_CHUNK)
                    raw_n += len(out)
                    if raw_n > entry.raw_bytes:
                        raise BundleRefused(
                            "raw_too_large",
                            f"{entry.name} decompresses beyond {entry.raw_bytes} bytes",
                        )
                    if out:
                        raw_hash.update(out)
                        yield out
                    data = d.unconsumed_tail
                    # Input used up and the output was not cut at RAW_CHUNK: read more.
                    # Otherwise call again (with b"" if needed) to drain pending output.
                    if not data and len(out) < RAW_CHUNK:
                        if d.eof and d.unused_data:
                            raise BundleRefused("trailing_data", f"{entry.name}: data after gzip")
                        break
        except zlib.error as exc:
            raise BundleRefused("bad_gzip", f"{entry.name}: {exc}") from None
        if not d.eof:
            raise BundleRefused("bad_gzip", f"{entry.name}: truncated gzip stream")
        if gz_n != entry.bytes or gz_hash.hexdigest() != entry.sha256:
            raise BundleRefused("file_sha_mismatch", f"{entry.name} does not match the manifest")
        if raw_n != entry.raw_bytes or raw_hash.hexdigest() != entry.raw_sha256:
            raise BundleRefused("raw_sha_mismatch", f"{entry.name}: decompressed data differs")

    def verify_files(self) -> dict[str, int]:
        """Stream every data member once (step 4). Returns raw bytes per table."""
        out = {}
        for table in TABLES:
            out[table] = sum(len(c) for c in self.raw_chunks(table))
        return out


def _read_member(tar: tarfile.TarFile, info: tarfile.TarInfo, cap: int) -> bytes:
    if info.size > cap:
        raise BundleRefused("member_too_large", f"{info.name} is above {cap} bytes")
    f = tar.extractfile(info)
    if f is None:
        raise BundleRefused("unsafe_member", info.name)
    data = f.read(cap + 1)
    if len(data) != info.size:
        raise BundleRefused("member_size_mismatch", info.name)
    return data


def _check_members(tar: tarfile.TarFile) -> dict[str, tarfile.TarInfo]:
    members: dict[str, tarfile.TarInfo] = {}
    # Unknown names and duplicates are refused one by one, so the member count stays
    # bounded by ALLOWED_MEMBERS without a separate check.
    for info in tar:
        try:
            filtered = tarfile.data_filter(info, _FILTER_ROOT)
        except tarfile.FilterError as exc:
            raise BundleRefused("unsafe_member", f"{info.name!r}: {type(exc).__name__}") from None
        if filtered.name != info.name:  # e.g. a leading "/" the filter would strip
            raise BundleRefused("unsafe_member", f"{info.name!r} is not a plain relative name")
        if not info.isreg():
            raise BundleRefused("unsafe_member", f"{info.name!r} is not a regular file")
        if info.name not in ALLOWED_MEMBERS:
            raise BundleRefused("unknown_member", f"{info.name!r} is not a bundle file")
        if info.name in members:
            raise BundleRefused("duplicate_member", info.name)
        members[info.name] = info
    missing = sorted(ALLOWED_MEMBERS - members.keys())
    if missing:
        raise BundleRefused("missing_member", ", ".join(missing))
    return members


def open_bundle(path: Path, sha256: str, releases_dir: Path | None = None) -> Bundle:
    """Steps 1 to 3 of the module docstring. The caller closes the Bundle."""
    check_committed(sha256, releases_dir or default_releases_dir())
    fh = path.open("rb")
    try:
        size = os.fstat(fh.fileno()).st_size
        if size > MAX_BUNDLE_BYTES:
            raise BundleRefused("too_large", f"{size} bytes is above {MAX_BUNDLE_BYTES}")
        actual, _ = sha256_stream(fh, MAX_BUNDLE_BYTES)
        if actual != sha256:
            raise BundleRefused("bundle_sha_mismatch", f"file sha256 is {actual}")
        # Trusted from here on (the bytes are the committed ones).
        fh.seek(0)
        try:
            tar = tarfile.open(fileobj=fh, mode="r:")  # closed by Bundle.close()
        except tarfile.TarError as exc:
            raise BundleRefused("not_a_tar", str(exc)) from None
        try:
            members = _check_members(tar)
            raw_manifest = _read_member(tar, members[MANIFEST_NAME], MAX_MANIFEST_BYTES)
            try:
                manifest = Manifest.model_validate(json.loads(raw_manifest.decode("utf-8")))
            except (ValueError, ValidationError) as exc:
                raise BundleRefused("manifest_invalid", str(exc)[:500]) from None
            for entry in manifest.files:
                if members[entry.name].size != entry.bytes:
                    raise BundleRefused("file_size_mismatch", f"{entry.name} size differs")
            texts = {}
            for name in (LICENSE_NAME, NOTICE_NAME):
                try:
                    texts[name] = _read_member(tar, members[name], MAX_TEXT_BYTES).decode("utf-8")
                except UnicodeDecodeError:
                    raise BundleRefused("license_invalid", f"{name} is not UTF-8") from None
            if "CC BY-SA 4.0" not in texts[NOTICE_NAME]:
                raise BundleRefused("license_invalid", "NOTICE lacks the CC BY-SA 4.0 notice")
        except BaseException:
            tar.close()
            raise
    except BaseException:
        fh.close()
        raise
    return Bundle(
        fh,
        tar,
        members,
        manifest,
        hashlib.sha256(raw_manifest).hexdigest(),
        sha256,
        texts[LICENSE_NAME],
        texts[NOTICE_NAME],
    )


# --- writing --------------------------------------------------------------------------


def manifest_bytes(manifest: Manifest) -> bytes:
    return (json.dumps(manifest.model_dump(), indent=2, sort_keys=True) + "\n").encode("utf-8")


def _tarinfo(name: str, size: int, mtime: int) -> tarfile.TarInfo:
    info = tarfile.TarInfo(name)
    info.size = size
    info.mtime = mtime
    info.mode = 0o644
    info.uid = info.gid = 0
    info.uname = info.gname = ""
    return info


def write_bundle(
    out: Path,
    manifest: Manifest,
    data_files: dict[str, Path],
    license_text: str,
    notice_text: str,
) -> dict[str, object]:
    """Write the tar atomically (`<out>.part`, then rename) and `<out>.sha256` next to
    it (sha256sum format, ready to copy into releases/rN.sha256)."""
    mtime = int(datetime.fromisoformat(manifest.created_at).timestamp())
    raw_manifest = manifest_bytes(manifest)
    part = out.with_name(out.name + ".part")
    try:
        with tarfile.open(part, "w", format=tarfile.PAX_FORMAT) as tar:
            for name, data in (
                (MANIFEST_NAME, raw_manifest),
                (LICENSE_NAME, license_text.encode("utf-8")),
                (NOTICE_NAME, notice_text.encode("utf-8")),
            ):
                tar.addfile(_tarinfo(name, len(data), mtime), io.BytesIO(data))
            for table in TABLES:
                path = data_files[table]
                with path.open("rb") as fh:
                    tar.addfile(_tarinfo(data_name(table), path.stat().st_size, mtime), fh)
        with part.open("rb") as fh:
            sha, size = sha256_stream(fh, MAX_BUNDLE_BYTES)
        part.replace(out)
    finally:
        if part.exists():
            part.unlink()
    out.with_name(out.name + ".sha256").write_text(f"{sha}  {out.name}\n", encoding="utf-8")
    return {
        "path": str(out),
        "bytes": size,
        "sha256": sha,
        "manifest_sha256": hashlib.sha256(raw_manifest).hexdigest(),
    }
