"""Corpus adapter interface (plan.md section 6).

A second corpus (e.g. Kubernetes docs, stretch goal) is a new adapter, not a new pipeline.
"""

from __future__ import annotations

from collections.abc import Iterator
from dataclasses import dataclass, field
from typing import Any, Protocol


@dataclass(frozen=True)
class LicenseInfo:
    spdx: str
    attribution: str
    source_url: str


@dataclass(frozen=True)
class SourceDocument:
    external_ref: str  # stable key of the deduplicated document
    title: str
    url: str
    text: str
    sentences: tuple[str, ...]
    content_hash: str
    metadata: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class Chunk:
    document_ref: str
    ordinal: int
    title: str
    text: str
    sentences: tuple[str, ...]


@dataclass(frozen=True)
class GoldRef:
    document_ref: str
    sent_ids: tuple[int, ...]


@dataclass(frozen=True)
class LabeledQuestion:
    external_id: str
    text: str
    answer: str
    qtype: str
    level: str
    gold: tuple[GoldRef, ...]


class CorpusAdapter(Protocol):
    name: str
    license: LicenseInfo

    def documents(self) -> Iterator[SourceDocument]: ...

    def chunk(self, doc: SourceDocument) -> list[Chunk]: ...

    def questions(self) -> Iterator[LabeledQuestion]: ...
