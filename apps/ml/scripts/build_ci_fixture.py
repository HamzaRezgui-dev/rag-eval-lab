"""Build the committed `ci` fixture from the pinned HotpotQA Parquet file.

Run once by a maintainer (not in CI, not at runtime). The Parquet file must have been
downloaded from the pinned revision; its sha256 is checked before anything is parsed.

    python -I scripts/build_ci_fixture.py <validation.parquet> <out_dir>

Writes <out_dir>/hotpotqa_distractor_validation_ci.jsonl and <out_dir>/manifest.json.
Needs pyarrow (requirements-tools.lock); the ml package is imported from ../src.
"""

from __future__ import annotations

import hashlib
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from rag_eval_ml.subsets import SUBSET_SEED, SUBSET_SIZES, QuestionRef, select_subset

DATASET_REPO = "hotpotqa/hotpot_qa"
DATASET_REVISION = "1908d6afbbead072334abe2965f91bd2709910ab"
DATASET_FILE = "distractor/validation-00000-of-00001.parquet"
DATASET_SHA256 = "c20b638ca82b21d04fe12e14ff417ad05153d4d215a65de54497fca4e972f7c6"
FIXTURE_NAME = "hotpotqa_distractor_validation_ci.jsonl"


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for block in iter(lambda: fh.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def main(parquet: Path, out_dir: Path) -> None:
    actual = sha256_file(parquet)
    if actual != DATASET_SHA256:
        raise SystemExit(f"sha256 mismatch: {actual} != {DATASET_SHA256}")

    import pyarrow
    import pyarrow.parquet as pq

    rows = pq.read_table(parquet).to_pylist()
    refs = [QuestionRef(id=r["id"], type=r["type"]) for r in rows]
    ids = select_subset(refs, SUBSET_SIZES["ci"], SUBSET_SEED)
    by_id = {r["id"]: r for r in rows}

    out_dir.mkdir(parents=True, exist_ok=True)
    out = out_dir / FIXTURE_NAME
    with out.open("w", encoding="utf-8", newline="\n") as fh:
        for qid in ids:
            fh.write(json.dumps(by_id[qid], ensure_ascii=False, sort_keys=True) + "\n")

    types: dict[str, int] = {}
    for qid in ids:
        types[by_id[qid]["type"]] = types.get(by_id[qid]["type"], 0) + 1
    manifest = {
        "dataset": {
            "repo": DATASET_REPO,
            "revision": DATASET_REVISION,
            "file": DATASET_FILE,
            "sha256": DATASET_SHA256,
            "url": f"https://huggingface.co/datasets/{DATASET_REPO}/resolve/"
            f"{DATASET_REVISION}/{DATASET_FILE}",
            "license": "CC-BY-SA-4.0",
            "rows": len(rows),
        },
        "subset": {
            "name": "ci",
            "size": len(ids),
            "seed": SUBSET_SEED,
            "rule": "sha256(seed:id) order, stratified by type (largest remainder)",
            "by_type": dict(sorted(types.items())),
        },
        "fixture": {"file": FIXTURE_NAME, "sha256": sha256_file(out)},
        "built_with": {"pyarrow": pyarrow.__version__, "python": sys.version.split()[0]},
    }
    (out_dir / "manifest.json").write_text(
        json.dumps(manifest, indent=2) + "\n", encoding="utf-8", newline="\n"
    )
    print(json.dumps(manifest["subset"]), manifest["fixture"]["sha256"])


if __name__ == "__main__":
    main(Path(sys.argv[1]), Path(sys.argv[2]))
