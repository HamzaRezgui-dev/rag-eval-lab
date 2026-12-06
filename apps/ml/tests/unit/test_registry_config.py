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
    assert cfg.name in ("fts", "dense:bge", "dense:granite", "hybrid", "hybrid_rerank")
    assert len(cfg.config_hash) == 64
    assert (cfg.rerank is not None) == (cfg.name == "hybrid_rerank")


# Hashes recorded in the M2 dev2000 run reports (eval/reports/dev2000/runs/*.md). M3 added
# optional fields (rrf_k, candidates, rerank); leaving them out of the canonical form when
# unset keeps every M2 config hash, so earlier runs still match their configs.
M2_CONFIG_HASHES = {
    "fts": "5c9438f3a36caf76fa3e56d144ec23da4741bec56f60ea52d8724a50b9028371",
    "dense-bge-exact": "9aa38c409375286a2d179c19711cc6266b6ab3f57208c8dfc96a939df19a09b9",
    "dense-bge-hnsw": "eabfd6a53bbbfc38fc32cb876acf65f34dbd5b41307adbba164ab7ba4daf1836",
    "dense-granite-exact": "a44603b59ad137e9b7d8437cc1e13fda7e541fa3c4bda7178f212f2a65f0b3b6",
    "dense-granite-hnsw": "79aef98ec21d8f8ab58dc2cecb67c95dee1bd57c4c70e82791c951fdd18ef9fb",
}


@pytest.mark.parametrize(("stem", "expected"), sorted(M2_CONFIG_HASHES.items()))
def test_m2_config_hashes_did_not_change(stem, expected):
    assert load_config(str(CONFIGS / f"{stem}.json")).config_hash == expected


def test_load_config_by_name_finds_the_committed_configs():
    assert load_config("hybrid").retriever == "hybrid"


HYBRID = {
    "name": "hybrid",
    "retriever": "hybrid",
    "embedder": "bge",
    "search_mode": "hnsw",
    "ef_search": 200,
    "rrf_k": 60,
    "candidates": 50,
}


def test_hybrid_fields_enter_the_hash_and_the_live_flag():
    base = RetrievalConfig.model_validate(HYBRID)
    assert base.canonical()["rrf_k"] == 60 and "rerank" not in base.canonical()
    assert base.live_equivalent
    for change in ({"rrf_k": 10}, {"candidates": 60}, {"search_mode": "exact", "ef_search": None}):
        assert RetrievalConfig.model_validate(HYBRID | change).config_hash != base.config_hash
    rr = RetrievalConfig.model_validate(
        HYBRID | {"name": "hybrid_rerank", "rerank": {"model": "granite-reranker", "top_n": 20}}
    )
    assert rr.canonical()["rerank"] == {"model": "granite-reranker", "top_n": 20}
    assert not rr.live_equivalent
    granite = RetrievalConfig.model_validate(HYBRID | {"embedder": "granite"})
    assert not granite.live_equivalent


@pytest.mark.parametrize(
    "change",
    [
        {"rrf_k": None},
        {"candidates": None},
        {"ef_search": 40},  # < candidates
        {"depth": 101},  # > 2 x candidates
        {"rerank": {"model": "granite-reranker", "top_n": 0}},
        {"rerank": {"model": "other", "top_n": 20}},
        {"rerank": {"model": "granite-reranker", "top_n": 20, "x": 1}},
        {"retriever": "dense"},  # hybrid fields on a dense config
    ],
)
def test_invalid_hybrid_configs_are_rejected(change):
    with pytest.raises(ValidationError):
        RetrievalConfig.model_validate(HYBRID | change)


def test_fts_and_dense_refuse_hybrid_fields():
    with pytest.raises(ValidationError):
        RetrievalConfig(name="fts", retriever="fts", search_mode="fts", rrf_k=60)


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
