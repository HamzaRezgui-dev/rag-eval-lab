"""`ml bundle fetch <https-url> <sha256>`: download a release bundle, no database.

Production runs it in the `bundle-fetch` one-shot: egress network, no credentials,
writes only the `bundles` volume. The `ops` one-shot that imports has the database
credentials and no egress (the same split as models-init / ml, ADR-050). The sha256
must be a committed one (releases/*.sha256) before anything is downloaded; the file is
streamed to a temporary name with a byte cap, checked, then renamed to `<sha256>.tar`.
HTTPS only, redirects included (GitHub release assets redirect to a CDN host).
"""

from __future__ import annotations

import hashlib
import os
import tempfile
import urllib.request
from pathlib import Path

from rag_eval_ml.bundle.archive import (
    BundleRefused,
    check_committed,
    default_releases_dir,
    sha256_stream,
)
from rag_eval_ml.bundle.manifest import MAX_BUNDLE_BYTES

_USER_AGENT = "rag-eval-lab-fetch/1"  # generic client name, no personal data


class _HttpsOnlyRedirects(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if not newurl.startswith("https://"):
            raise BundleRefused("insecure_url", "redirect to a non-HTTPS URL")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def default_bundle_dir() -> Path:
    return Path(os.environ.get("BUNDLE_DIR", "/bundles"))


def fetch_bundle(
    url: str,
    sha256: str,
    dest_dir: Path | None = None,
    releases_dir: Path | None = None,
    timeout: float = 60.0,
) -> dict[str, object]:
    check_committed(sha256, releases_dir or default_releases_dir())
    if not url.startswith("https://"):
        raise BundleRefused("insecure_url", "only https:// URLs are fetched")
    dest_dir = dest_dir or default_bundle_dir()
    dest = dest_dir / f"{sha256}.tar"
    if dest.exists():
        with dest.open("rb") as fh:
            actual, size = sha256_stream(fh, MAX_BUNDLE_BYTES)
        if actual == sha256:
            return {"path": str(dest), "bytes": size, "sha256": sha256, "downloaded": False}
        dest.unlink()
    fd, tmp_name = tempfile.mkstemp(dir=dest_dir, prefix=".fetch-", suffix=".part")
    part = Path(tmp_name)
    out = os.fdopen(fd, "wb")
    try:
        opener = urllib.request.build_opener(_HttpsOnlyRedirects)
        req = urllib.request.Request(url, headers={"User-Agent": _USER_AGENT})  # noqa: S310 (https checked)
        h = hashlib.sha256()
        n = 0
        with out, opener.open(req, timeout=timeout) as resp:
            while block := resp.read(1 << 20):
                n += len(block)
                if n > MAX_BUNDLE_BYTES:
                    raise BundleRefused("too_large", f"more than {MAX_BUNDLE_BYTES} bytes")
                h.update(block)
                out.write(block)
            out.flush()
            os.fsync(out.fileno())
        if h.hexdigest() != sha256:
            raise BundleRefused("bundle_sha_mismatch", f"downloaded file sha256 is {h.hexdigest()}")
        part.chmod(0o644)
        part.replace(dest)
    finally:
        out.close()
        if part.exists():
            part.unlink()
    return {"path": str(dest), "bytes": n, "sha256": sha256, "downloaded": True}
