"""ml-cli-only edges: the ranx cross-check at the depth cut, and loaders that must verify
pinned files before any parser or model code touches them (SC-4, SC-5).

Needs the ml-cli venv (ranx, pyarrow, torch); no model files.
"""

from __future__ import annotations

import pytest

from rag_eval_ml import hub
from rag_eval_ml.eval.metrics import Judged, question_metrics
from rag_eval_ml.eval.ranx_check import cross_check, ranx_per_question
from rag_eval_ml.pins import GRANITE_EMBED_SMALL_R2, HOTPOTQA, HOTPOTQA_PARQUET

pytestmark = pytest.mark.cli

KS = (1, 2, 5, 10, 20)


# --- depth cut -------------------------------------------------------------------------------


def test_cross_check_cuts_both_sides_at_depth():
    """A gold paragraph beyond the depth is invisible to both implementations. Without
    the cut the own module would give MRR 1/120 and the check would still compare equal
    values only by luck of what ranx sees."""
    ranking = (*range(1000, 1119), 7, 8)  # gold 7 at rank 120, gold 8 at 121
    item = Judged("deep", "bridge", frozenset({7, 8}), ranking)
    theirs = ranx_per_question([item], KS, depth=100)["deep"]
    assert theirs["mrr"] == 0.0 and theirs["recall@20"] == 0.0
    assert question_metrics(ranking, {7, 8}, KS)["mrr"] == pytest.approx(1 / 120)
    check = cross_check([item], KS, depth=100)
    assert check["max_abs_diff"] == 0.0 and check["n_questions"] == 1


def test_cross_check_at_exactly_depth():
    ranking = (*range(1000, 1099), 7)  # gold at rank 100 == depth
    item = Judged("edge", "bridge", frozenset({7, 8}), ranking)
    theirs = ranx_per_question([item], KS, depth=100)["edge"]
    assert theirs["mrr"] == pytest.approx(1 / 100)
    assert cross_check([item], KS, depth=100)["max_abs_diff"] <= 1e-12


def test_cross_check_detects_a_real_disagreement(monkeypatch):
    """The check is only worth something if it can fail: corrupt the own MRR and the
    reported difference must show it."""
    import rag_eval_ml.eval.ranx_check as rc

    real = rc.question_metrics

    def off_by_one_rank(ranking, gold, ks, ndcg_k):
        m = real(ranking, gold, ks, ndcg_k)
        m["mrr"] = 1.0 / (1.0 / m["mrr"] + 1) if m["mrr"] else 0.0
        return m

    monkeypatch.setattr(rc, "question_metrics", off_by_one_rank)
    items = [Judged("q", "bridge", frozenset({1, 2}), (9, 1, 2))]
    assert cross_check(items, KS, depth=100)["max_abs_diff"] == pytest.approx(0.5 - 1 / 3)


# --- loaders verify before parsing -----------------------------------------------------------


def _plant(cache, repo, path, content: bytes):
    p = hub.local_path(cache, repo, repo.file(path))
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_bytes(content)
    return p


def test_dataset_loader_refuses_a_missing_or_tampered_parquet(tmp_path, monkeypatch):
    import pyarrow.parquet as pq

    from rag_eval_ml.dataset import load_hotpotqa_subset

    parsed = []
    monkeypatch.setattr(pq, "ParquetFile", lambda *a, **k: parsed.append(a))
    with pytest.raises(FileNotFoundError):
        load_hotpotqa_subset(tmp_path, "dev2000")
    _plant(tmp_path, HOTPOTQA, HOTPOTQA_PARQUET, b"PAR1 truncated or replaced PAR1")
    with pytest.raises(hub.IntegrityError, match="size"):
        load_hotpotqa_subset(tmp_path, "dev2000")
    assert parsed == []  # pyarrow never opened the file


def test_torch_embedder_verifies_every_file_and_loads_safetensors_only(tmp_path, monkeypatch):
    import sentence_transformers

    from rag_eval_ml.embedders.registry import GRANITE
    from rag_eval_ml.embedders.torch_embedder import TorchEmbedder

    calls = []

    class FakeST:
        def __init__(self, path, **kwargs):
            calls.append((path, kwargs))
            self.tokenizer = None

        def eval(self):
            return self

    monkeypatch.setattr(sentence_transformers, "SentenceTransformer", FakeST)
    for var in ("HF_HUB_OFFLINE", "TRANSFORMERS_OFFLINE"):
        monkeypatch.setenv(var, "1")

    # 1. a tampered snapshot is refused before sentence-transformers sees it
    for f in GRANITE_EMBED_SMALL_R2.files:
        _plant(tmp_path, GRANITE_EMBED_SMALL_R2, f.path, b"tampered")
    with pytest.raises(hub.IntegrityError):
        TorchEmbedder(tmp_path, GRANITE)
    assert calls == []

    # 2. with verification passing, the model is loaded offline, safetensors only
    monkeypatch.setattr(hub, "verify_repo", lambda cache, repo: hub.repo_dir(cache, repo))
    TorchEmbedder(tmp_path, GRANITE)
    ((path, kwargs),) = calls
    assert path == str(hub.repo_dir(tmp_path, GRANITE_EMBED_SMALL_R2))
    assert kwargs["local_files_only"] is True
    assert kwargs["trust_remote_code"] is False
    assert kwargs["model_kwargs"]["use_safetensors"] is True
    assert kwargs["device"] == "cpu"
