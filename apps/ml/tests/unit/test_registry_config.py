"""Embedder registry, eval configs, run keys and vector hashes."""

import json
from pathlib import Path

import numpy as np
import pytest
from pydantic import ValidationError

from rag_eval_ml.embed import eval_query_text, fixed_batches, token_budget_batches, vectors_hash
from rag_eval_ml.embedders.registry import BGE, GRANITE, REGISTRY, document_text, get_spec
from rag_eval_ml.eval.config import RetrievalConfig, load_config
from rag_eval_ml.eval.runner import (
    compute_run_key,
    max_metric_diff,
    rebuild_check,
    rebuild_tolerance,
)

_PARENTS = Path(__file__).resolve().parents
REPO = _PARENTS[4] if len(_PARENTS) > 4 else Path("/nonexistent")  # checkout root
CONFIGS = REPO / "eval" / "configs"
if not CONFIGS.exists():  # inside the image
    CONFIGS = Path("/app/eval/configs")


def test_registry_ids_and_runtimes():
    assert set(REGISTRY) == {"bge", "granite"}
    assert BGE.runtime == "onnx-fp32" and BGE.artifact == "onnx/model.onnx"
    assert GRANITE.runtime == "torch-fp32" and GRANITE.artifact == "model.safetensors"
    assert BGE.live_available and not GRANITE.live_available
    assert get_spec("bge") is get_spec("bge-small-en-v1.5") is BGE
    with pytest.raises(KeyError):
        get_spec("nope")


def test_bge_uses_the_model_card_query_prefix_and_no_doc_prefix():
    assert BGE.query_prefix == "Represent this sentence for searching relevant passages: "
    assert BGE.doc_prefix == "" and GRANITE.query_prefix == GRANITE.doc_prefix == ""


def test_registry_row_matches_the_embedder_table_columns():
    migration = REPO / "db" / "migrations" / "20261206090000_dense_and_eval.sql"
    row = BGE.registry_row()
    assert row["artifact_sha256"] == BGE.pins.file("onnx/model.onnx").sha256
    if migration.exists():  # checkout only; the image has no db/ folder
        sql = migration.read_text()
        block = sql[
            sql.index("CREATE TABLE rag.embedder") : sql.index("CREATE TABLE rag.embedding_set")
        ]
        for col in row:
            assert f"\n  {col} " in block, col


def test_document_text_is_title_prefixed():
    assert document_text("Alpha", "Alpha is a letter.") == "Alpha. Alpha is a letter."


def test_eval_queries_use_the_live_normalization_without_the_length_cap():
    assert eval_query_text("  Who\twas \uff21\uff22\uff23?\x00 ") == "Who was ABC?"
    long_q = "word " * 100  # 500 chars: over the live 300 cap, fine for the eval
    assert eval_query_text(long_q) == long_q.strip()


@pytest.mark.parametrize("path", sorted(CONFIGS.glob("*.json")), ids=lambda p: p.stem)
def test_committed_configs_are_valid(path):
    cfg = load_config(str(path))
    assert cfg.name in ("fts", "dense:bge", "dense:granite")
    assert len(cfg.config_hash) == 64


def test_config_hash_ignores_description_only():
    a = RetrievalConfig(name="fts", retriever="fts", search_mode="fts", description="x")
    b = RetrievalConfig(name="fts", retriever="fts", search_mode="fts", description="y")
    c = RetrievalConfig(name="fts", retriever="fts", search_mode="fts", depth=50)
    assert a.config_hash == b.config_hash != c.config_hash


@pytest.mark.parametrize(
    "bad",
    [
        {"name": "x", "retriever": "fts", "search_mode": "exact"},
        {"name": "x", "retriever": "dense", "search_mode": "exact"},
        {"name": "x", "retriever": "dense", "embedder": "bge", "search_mode": "hnsw"},
        {
            "name": "x",
            "retriever": "dense",
            "embedder": "bge",
            "search_mode": "hnsw",
            "ef_search": 40,
        },
        {
            "name": "x",
            "retriever": "dense",
            "embedder": "bge",
            "search_mode": "exact",
            "ef_search": 100,
        },
        {"name": "x", "retriever": "fts", "search_mode": "fts", "ks": [1, 200]},
        {"name": "x", "retriever": "fts", "search_mode": "fts", "unknown": 1},
    ],
)
def test_invalid_configs_are_rejected(bad):
    with pytest.raises(ValidationError):
        RetrievalConfig.model_validate_json(json.dumps(bad))


def test_run_key_changes_with_every_component():
    base = ("c" * 64, {"bge": {"embeddings_hash": "e"}}, "h" * 64, "sha", "exact")
    key = compute_run_key(*base)
    assert compute_run_key(*base) == key
    for i, other in enumerate(["d" * 64, {"bge": {"embeddings_hash": "f"}}, "i" * 64, "x", "hnsw"]):
        changed = list(base)
        changed[i] = other
        assert compute_run_key(*changed) != key


def test_max_metric_diff():
    a = {"overall": {"recall@1": 0.5, "n": 3}, "bridge": {"mrr": 0.25}}
    assert max_metric_diff(a, a) == 0.0
    b = {"overall": {"recall@1": 0.5, "n": 3}, "bridge": {"mrr": 0.3}}
    assert max_metric_diff(a, b) == pytest.approx(0.05)
    assert max_metric_diff(a, {"overall": {}}) == float("inf")


def test_vectors_hash_is_order_and_bit_sensitive():
    v = np.arange(384, dtype=np.float32)
    w = v.copy()
    w[5] = np.nextafter(w[5], np.float32(1000))  # one ulp
    rows = [("a", v), ("b", v)]
    assert vectors_hash(rows) == vectors_hash([("a", v.copy()), ("b", v.copy())])
    assert vectors_hash(rows) != vectors_hash([("b", v), ("a", v)])
    assert vectors_hash(rows) != vectors_hash([("a", v), ("b", w)])


def test_fixed_batches_do_not_depend_on_what_is_done():
    ids = list(range(10))
    assert fixed_batches(ids, 4) == [[0, 1, 2, 3], [4, 5, 6, 7], [8, 9]]


def test_token_budget_batches_bound_count_and_padded_tokens():
    ids = list(range(10))
    lengths = [10, 10, 10, 10, 100, 100, 100, 500, 500, 512]
    batches = token_budget_batches(ids, lengths, max_batch=3, max_padded_tokens=1000)
    assert batches == [[0, 1, 2], [3, 4, 5], [6, 7], [8], [9]]
    for b in batches:
        assert len(b) <= 3
        longest = max(lengths[i] for i in b)
        assert longest * len(b) <= 1000 or len(b) == 1
    assert [i for b in batches for i in b] == ids  # order kept, nothing lost
    assert token_budget_batches(ids, lengths, 3, 1000) == batches  # deterministic


def test_rebuild_tolerance_is_max_of_three_questions_and_one_percent():
    assert rebuild_tolerance(100) == pytest.approx(3 / 100)  # 3 questions > 1 question
    assert rebuild_tolerance(300) == pytest.approx(3 / 300)  # 3 questions = 1%
    assert rebuild_tolerance(402) == pytest.approx(0.01)  # 4.02 questions
    assert rebuild_tolerance(2000) == pytest.approx(0.01)
    assert rebuild_tolerance(0) == 0.0


def test_rebuild_check_is_per_group():
    def run(overall, bridge, comparison):
        return {
            "overall": {"n": 2000, "recall@10": overall},
            "bridge": {"n": 1598, "recall@10": bridge},
            "comparison": {"n": 402, "recall@10": comparison},
        }

    base = run(0.80, 0.78, 0.90)
    # the granite case of 2026-12-06: 2 of 402 comparison questions moved
    ok = rebuild_check(base, run(0.80, 0.78, 0.90 - 2 / 402))
    assert ok["within_tolerance"] and ok["groups"]["comparison"]["ok"]
    assert ok["groups"]["comparison"]["margin"] == pytest.approx(0.01 / (2 / 402))
    # 5 of 402 is 0.0124 > 0.01: outside, even though overall barely moved
    bad = rebuild_check(base, run(0.80, 0.78, 0.90 - 5 / 402))
    assert not bad["within_tolerance"] and not bad["groups"]["comparison"]["ok"]
    assert bad["groups"]["overall"]["ok"]
    same = rebuild_check(base, base)
    assert same["within_tolerance"] and same["max_abs_metric_diff"] == 0.0
