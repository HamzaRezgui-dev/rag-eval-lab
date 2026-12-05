"""Text normalization shared by ingest and the request path."""

from __future__ import annotations

import hashlib
import re
import unicodedata

# Cc (control), Cs (surrogates) and U+FEFF (BOM / zero-width no-break space) are
# removed; \t \n \r become spaces first. Same rules as apps/api/src/common/text.ts.
_WS = re.compile(r"\s+")


class QueryTooLongError(ValueError):
    """Raised when a query exceeds the UTF-8 byte cap after normalization."""


def normalize_query(raw: str, max_chars: int = 300, max_bytes: int = 600) -> str:
    """Normalize a user query before it reaches SQL.

    NFKC, control characters (including NUL, which Postgres rejects in text) removed,
    whitespace collapsed. Raises QueryTooLongError if the result is over the caps.
    """
    text = unicodedata.normalize("NFKC", raw)
    text = "".join(
        " " if ch in "\t\n\r" else ch
        for ch in text
        if ch in "\t\n\r" or (ch != "\ufeff" and unicodedata.category(ch) not in ("Cc", "Cs"))
    )
    text = _WS.sub(" ", text).strip()
    if len(text) > max_chars or len(text.encode("utf-8")) > max_bytes:
        raise QueryTooLongError("query too long")
    return text


def normalize_paragraph(text: str) -> str:
    """Normalization used for the paragraph dedup key (not for display)."""
    return _WS.sub(" ", unicodedata.normalize("NFC", text)).strip()


def sha256_hex(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()
