"""HotpotQA distractor adapter.

One document per deduplicated paragraph, one chunk per document (whole paragraph,
ADR-007). Dedup key: (title, sha256(normalized paragraph text)). Gold labels are
resolved per question from its own 10 context paragraphs, then mapped to the
deduplicated document.

Input records have the shape of the Hugging Face Parquet rows (and of the committed
`ci` fixture, which is a JSONL dump of those rows):
  {id, question, answer, type, level,
   supporting_facts: {title: [...], sent_id: [...]},
   context: {title: [...], sentences: [[...], ...]}}
"""

from __future__ import annotations

import json
from collections.abc import Iterable, Iterator
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from urllib.parse import quote

from rag_eval_ml.adapters.base import (
    Chunk,
    GoldRef,
    LabeledQuestion,
    LicenseInfo,
    SourceDocument,
)
from rag_eval_ml.text import normalize_paragraph, sha256_hex

ADAPTER_NAME = "hotpotqa-distractor-validation"
ADAPTER_VERSION = "1"

HOTPOTQA_LICENSE = LicenseInfo(
    spdx="CC-BY-SA-4.0",
    attribution=(
        "Questions and paragraphs from HotpotQA (Yang et al., 2018), licensed CC BY-SA 4.0; "
        "paragraph text from Wikipedia, CC BY-SA. Modified: paragraphs deduplicated and "
        "merged into a single pool."
    ),
    source_url="https://huggingface.co/datasets/hotpotqa/hotpot_qa",
)

VALID_TYPES = ("bridge", "comparison")


def document_ref(title: str, content_hash: str) -> str:
    return f"{title}\x1f{content_hash}"


def wikipedia_url(title: str) -> str:
    return "https://en.wikipedia.org/wiki/" + quote(title.replace(" ", "_"), safe="")


@dataclass
class IngestReport:
    n_questions: int = 0
    n_paragraphs_seen: int = 0
    n_documents: int = 0
    n_duplicates_merged: int = 0
    titles_with_differing_text: int = 0
    gold_missing_title: int = 0
    gold_invalid_sent_id: int = 0
    by_type: dict[str, int] = field(default_factory=dict)

    def as_dict(self) -> dict[str, Any]:
        return dict(self.__dict__)


def load_jsonl(path: Path) -> list[dict[str, Any]]:
    with path.open(encoding="utf-8") as fh:
        return [json.loads(line) for line in fh if line.strip()]


class HotpotQAAdapter:
    name = ADAPTER_NAME
    license = HOTPOTQA_LICENSE

    def __init__(self, records: Iterable[dict[str, Any]]):
        self.report = IngestReport()
        self._docs: dict[str, SourceDocument] = {}
        self._questions: list[LabeledQuestion] = []
        self.differing_text_titles: list[str] = []  # titles seen with 2+ different texts
        self._build(records)

    def _build(self, records: Iterable[dict[str, Any]]) -> None:
        texts_by_title: dict[str, set[str]] = {}
        for rec in records:
            qtype = rec["type"]
            if qtype not in VALID_TYPES:
                raise ValueError(f"unknown question type {qtype!r} in {rec['id']}")
            ctx_titles: list[str] = list(rec["context"]["title"])
            ctx_sents: list[list[str]] = [list(s) for s in rec["context"]["sentences"]]
            local: dict[str, tuple[str, int]] = {}  # title -> (doc ref, n sentences)
            for title, sentences in zip(ctx_titles, ctx_sents, strict=True):
                self.report.n_paragraphs_seen += 1
                text = "".join(sentences)
                content_hash = sha256_hex(normalize_paragraph(text))
                ref = document_ref(title, content_hash)
                if ref in self._docs:
                    self.report.n_duplicates_merged += 1
                else:
                    self._docs[ref] = SourceDocument(
                        external_ref=ref,
                        title=title,
                        url=wikipedia_url(title),
                        text=text,
                        sentences=tuple(sentences),
                        content_hash=content_hash,
                    )
                    texts_by_title.setdefault(title, set()).add(content_hash)
                # First occurrence wins if a question lists the same title twice.
                local.setdefault(title, (ref, len(sentences)))

            sent_ids: dict[str, list[int]] = {}
            sf = rec["supporting_facts"]
            for title, sid in zip(sf["title"], sf["sent_id"], strict=True):
                if title not in local:
                    self.report.gold_missing_title += 1
                    continue
                if not 0 <= int(sid) < local[title][1]:
                    self.report.gold_invalid_sent_id += 1
                    continue
                sent_ids.setdefault(title, [])
                if int(sid) not in sent_ids[title]:
                    sent_ids[title].append(int(sid))
            gold = tuple(
                GoldRef(document_ref=local[t][0], sent_ids=tuple(sorted(ids)))
                for t, ids in sent_ids.items()
            )
            self._questions.append(
                LabeledQuestion(
                    external_id=rec["id"],
                    text=rec["question"],
                    answer=rec["answer"],
                    qtype=qtype,
                    level=rec.get("level") or "",
                    gold=gold,
                )
            )
            self.report.n_questions += 1
            self.report.by_type[qtype] = self.report.by_type.get(qtype, 0) + 1
        self.report.n_documents = len(self._docs)
        self.differing_text_titles = sorted(t for t, h in texts_by_title.items() if len(h) > 1)
        self.report.titles_with_differing_text = len(self.differing_text_titles)

    def documents(self) -> Iterator[SourceDocument]:
        return iter(self._docs.values())

    def chunk(self, doc: SourceDocument) -> list[Chunk]:
        return [
            Chunk(
                document_ref=doc.external_ref,
                ordinal=0,
                title=doc.title,
                text=doc.text,
                sentences=doc.sentences,
            )
        ]

    def questions(self) -> Iterator[LabeledQuestion]:
        return iter(self._questions)
