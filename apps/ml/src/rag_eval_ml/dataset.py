"""Pinned HotpotQA Parquet file -> records of one subset (ml-cli: needs pyarrow).

The file's size and sha256 are checked before pyarrow parses anything (SC-4, SC-7).
Memory stays bounded: the id and type columns are read first to select the subset,
then the file is streamed in record batches and only selected rows are kept.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

from rag_eval_ml import hub
from rag_eval_ml.ingest import Source
from rag_eval_ml.pins import HOTPOTQA, HOTPOTQA_PARQUET
from rag_eval_ml.subsets import SUBSET_SIZES, QuestionRef, select_subset

EXPECTED_ROWS = 7405


def load_hotpotqa_subset(cache: Path, subset: str, batch_size: int = 512) -> Source:
    import pyarrow.parquet as pq

    path = hub.verified_path(cache, HOTPOTQA, HOTPOTQA_PARQUET)
    pf = pq.ParquetFile(path)
    if pf.metadata.num_rows != EXPECTED_ROWS:
        raise ValueError(f"expected {EXPECTED_ROWS} rows, got {pf.metadata.num_rows}")
    keys = pf.read(columns=["id", "type"]).to_pylist()
    wanted = select_subset(
        (QuestionRef(id=r["id"], type=r["type"]) for r in keys), SUBSET_SIZES[subset]
    )
    wanted_set = set(wanted)
    kept: dict[str, dict[str, Any]] = {}
    for batch in pf.iter_batches(batch_size=batch_size):
        for row in batch.to_pylist():
            if row["id"] in wanted_set:
                kept[row["id"]] = row
    return Source(records=[kept[i] for i in wanted], dataset_revision=HOTPOTQA.revision)
