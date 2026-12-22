"""Bundle manifest (ADR-022, system-design 6.4): the schema, validated strictly.

The manifest is only read after the bundle's sha256 matched a committed value, so it is
trusted content; it is still validated field by field, and nothing in it is ever used as
an SQL identifier (tables come from sqlid.TABLES, columns from the catalog; the importer
compares, it does not take).
"""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from rag_eval_ml.bundle.sqlid import TABLES, check_columns

FORMAT = "rag-eval-lab-bundle"
FORMAT_VERSION = 1

MANIFEST_NAME = "manifest.json"
LICENSE_NAME = "LICENSE"
NOTICE_NAME = "NOTICE"

GiB = 1024**3
# Caps (DB-4). The whole bundle (~200 MB expected for `full`), one decompressed file,
# the manifest and the two text files. A bundle beyond them is refused before parsing.
MAX_BUNDLE_BYTES = 8 * GiB
MAX_RAW_BYTES = 4 * GiB
MAX_MANIFEST_BYTES = 1024 * 1024
MAX_TEXT_BYTES = 256 * 1024

HEX64 = r"^[0-9a-f]{64}$"
SUBSET_PATTERN = r"^[a-z0-9][a-z0-9_-]{0,31}$"
EMBEDDER_PATTERN = r"^[a-z0-9][a-z0-9.-]{0,40}$"  # same CHECK as rag.embedder.id
UUID_PATTERN = r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"


def data_name(table: str) -> str:
    return f"{table}.csv.gz"


ALLOWED_MEMBERS = frozenset({MANIFEST_NAME, LICENSE_NAME, NOTICE_NAME, *map(data_name, TABLES)})


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


class FileEntry(_Strict):
    table: str
    name: str
    columns: list[str] = Field(min_length=1, max_length=64)
    rows: int = Field(ge=0)
    bytes: int = Field(ge=1, le=MAX_BUNDLE_BYTES)  # gzip member size
    sha256: str = Field(pattern=HEX64)  # of the gzip member
    raw_bytes: int = Field(ge=0, le=MAX_RAW_BYTES)  # decompressed CSV size: the cap
    raw_sha256: str = Field(pattern=HEX64)

    @field_validator("table")
    @classmethod
    def _known_table(cls, v: str) -> str:
        if v not in TABLES:
            raise ValueError(f"unknown table {v!r}")
        return v

    @field_validator("columns")
    @classmethod
    def _column_names(cls, v: list[str]) -> list[str]:
        # Compared with the catalog by the importer, never used as SQL; still plain names.
        check_columns(v)
        return v

    @model_validator(mode="after")
    def _name_matches(self) -> FileEntry:
        if self.name != data_name(self.table):
            raise ValueError(f"file name {self.name!r} does not match table {self.table!r}")
        return self


class CorpusEntry(_Strict):
    id: int = Field(ge=1)
    subset: str = Field(pattern=SUBSET_PATTERN)
    corpus_hash: str = Field(pattern=HEX64)
    vectors: bool


class EmbeddingSetEntry(_Strict):
    id: int = Field(ge=1)
    embedder: str = Field(pattern=EMBEDDER_PATTERN)
    embeddings_hash: str = Field(pattern=HEX64)
    question_embeddings_hash: str = Field(pattern=HEX64)
    n_vectors: int = Field(ge=1)
    n_question_vectors: int = Field(ge=1)
    m: int = Field(ge=4, le=64)
    ef_construction: int = Field(ge=16, le=512)


class ParityEntry(_Strict):
    run_id: str = Field(pattern=UUID_PATTERN)
    config_name: str = Field(max_length=100)
    search_mode: Literal["hnsw", "exact"]
    ef_search: int = Field(ge=10, le=1000)
    k: int = Field(ge=1, le=20)


class LicenseEntry(_Strict):
    spdx: Literal["CC-BY-SA-4.0"]
    attribution: str = Field(max_length=2000)
    source_url: str = Field(max_length=500)
    modified: str = Field(max_length=500)


class Manifest(_Strict):
    format: Literal["rag-eval-lab-bundle"]
    format_version: Literal[1]
    created_at: str = Field(max_length=40)
    code_version: str = Field(max_length=100)
    migration_version: str = Field(pattern=r"^[0-9]{14}$")
    postgres: str = Field(max_length=100)
    pgvector: str = Field(max_length=40)
    served_subset: str = Field(pattern=SUBSET_PATTERN)
    corpora: list[CorpusEntry] = Field(min_length=1, max_length=8)
    embedding_set: EmbeddingSetEntry
    parity: ParityEntry
    runs: int = Field(ge=1)
    files: list[FileEntry]
    license: LicenseEntry

    @model_validator(mode="after")
    def _consistent(self) -> Manifest:
        if [f.table for f in self.files] != list(TABLES):
            raise ValueError("files must list every bundle table exactly once, in load order")
        served = [c for c in self.corpora if c.vectors]
        if len(served) != 1 or served[0].subset != self.served_subset:
            raise ValueError("exactly one corpus ships vectors, and it is the served subset")
        if len({c.subset for c in self.corpora}) != len(self.corpora):
            raise ValueError("a subset appears twice")
        if len({c.id for c in self.corpora}) != len(self.corpora):
            raise ValueError("a corpus id appears twice")
        return self

    @property
    def served(self) -> CorpusEntry:
        return next(c for c in self.corpora if c.vectors)

    def file(self, table: str) -> FileEntry:
        return next(f for f in self.files if f.table == table)
