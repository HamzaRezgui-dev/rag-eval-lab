"""CrossEncoderReranker loading and scoring contract (M3 test pass), with fake torch and
transformers modules so it runs without the 600 MB cli venv or the model files:

- the snapshot is verified before transformers opens anything (threat model SC-4/SC-5);
- offline only, local files only, safetensors only, never remote code;
- truncation of the passage side at 512 tokens (or less if the tokenizer says so);
- deterministic: the same pairs give the same batches and scores, in input order, and a
  pair longer than the token budget still gets its own batch (never dropped)."""

import contextlib
import sys
import types
from pathlib import Path

import pytest

from rag_eval_ml import rerank as rerank_mod
from rag_eval_ml.rerank import MAX_LENGTH, CrossEncoderReranker, load_reranker


class Recorder:
    def __init__(self):
        self.events = []


@pytest.fixture
def fakes(monkeypatch, tmp_path):
    rec = Recorder()

    class Tok:
        model_max_length = 8192

        @classmethod
        def from_pretrained(cls, path, **kw):
            rec.events.append(("tokenizer", path, kw))
            return cls()

    class Model:
        config = types.SimpleNamespace(num_labels=1)

        @classmethod
        def from_pretrained(cls, path, **kw):
            rec.events.append(("model", path, kw))
            return cls()

        def eval(self):
            rec.events.append(("eval",))
            return self

    torch = types.ModuleType("torch")
    torch.float32 = "float32"
    torch.set_num_threads = lambda n: rec.events.append(("threads", n))
    torch.inference_mode = contextlib.nullcontext
    transformers = types.ModuleType("transformers")
    transformers.AutoTokenizer = Tok
    transformers.AutoModelForSequenceClassification = Model
    monkeypatch.setitem(sys.modules, "torch", torch)
    monkeypatch.setitem(sys.modules, "transformers", transformers)

    def verify_repo(cache, pins):
        rec.events.append(("verify", cache, pins.repo))
        return cache / "snapshot"

    monkeypatch.setattr(rerank_mod.hub, "verify_repo", verify_repo)
    for var in ("HF_HUB_OFFLINE", "TRANSFORMERS_OFFLINE"):
        monkeypatch.setenv(var, "placeholder")
        monkeypatch.delenv(var)
    return types.SimpleNamespace(rec=rec, Tok=Tok, Model=Model, cache=tmp_path)


def test_files_are_verified_before_transformers_opens_them(fakes):
    CrossEncoderReranker(fakes.cache, threads=3)
    kinds = [e[0] for e in fakes.rec.events]
    assert kinds.index("verify") < kinds.index("tokenizer") < kinds.index("model")
    # both loaders open the verified snapshot directory, nothing else
    snapshot = str(fakes.cache / "snapshot")
    assert [e[1] for e in fakes.rec.events if e[0] in ("tokenizer", "model")] == [snapshot] * 2
    assert ("threads", 3) in fakes.rec.events


def test_offline_local_safetensors_and_no_remote_code(fakes):
    import os

    CrossEncoderReranker(fakes.cache)
    tok_kw = next(e[2] for e in fakes.rec.events if e[0] == "tokenizer")
    model_kw = next(e[2] for e in fakes.rec.events if e[0] == "model")
    assert tok_kw["local_files_only"] is True and tok_kw["trust_remote_code"] is False
    assert model_kw["local_files_only"] is True and model_kw["trust_remote_code"] is False
    assert model_kw["use_safetensors"] is True  # never a pickle
    assert os.environ["HF_HUB_OFFLINE"] == "1" and os.environ["TRANSFORMERS_OFFLINE"] == "1"
    assert ("eval",) in fakes.rec.events  # inference mode: no dropout


def test_a_model_with_more_than_one_logit_is_refused(fakes):
    fakes.Model.config = types.SimpleNamespace(num_labels=2)
    with pytest.raises(ValueError, match="single-logit"):
        CrossEncoderReranker(fakes.cache)


def test_max_length_is_512_unless_the_tokenizer_allows_less(fakes):
    assert MAX_LENGTH == 512
    assert CrossEncoderReranker(fakes.cache).max_length == 512
    fakes.Tok.model_max_length = 256
    r = CrossEncoderReranker(fakes.cache)
    assert r.max_length == 256 and r.revision_info["max_length"] == 256


def test_unknown_reranker_alias_is_refused_before_loading(fakes):
    with pytest.raises(KeyError, match="unknown reranker"):
        load_reranker(Path(fakes.cache), "bge-reranker", 1)
    assert fakes.rec.events == []


# --- scoring: truncation side, determinism, budget overflow ---------------------------------


class ScoringTok:
    """Token length = 2 + words of the passage, capped at max_length; records the call."""

    def __init__(self):
        self.calls = []

    def __call__(self, queries, passages, truncation, max_length):
        self.calls.append({"queries": list(queries), "truncation": truncation, "max": max_length})
        ids = [[sum(map(ord, p)) % 97] * min(max_length, 2 + len(p.split())) for p in passages]
        return {"input_ids": ids, "attention_mask": [[1] * len(x) for x in ids]}

    def pad(self, features, return_tensors):
        return {"ids": [f["input_ids"] for f in features]}


class ScoringModel:
    """Score depends on the pair's own tokens only (not on its batch neighbours)."""

    def __init__(self):
        self.batches = []

    def __call__(self, ids):
        self.batches.append([len(x) for x in ids])

        class T(list):
            def view(self, *_):
                return self

            def float(self):
                return self

        return types.SimpleNamespace(logits=T(float(len(x) * 10 + x[0]) for x in ids))


def scorer(batch_size=4, max_batch_tokens=40, max_length=12):
    r = CrossEncoderReranker.__new__(CrossEncoderReranker)
    r._tok, r._model = ScoringTok(), ScoringModel()
    r._torch = types.SimpleNamespace(inference_mode=contextlib.nullcontext)
    r.batch_size, r.max_batch_tokens, r.max_length = batch_size, max_batch_tokens, max_length
    return r


PASSAGES = ["Alien Resurrection. " + "w " * n for n in (30, 1, 7, 3, 3, 12, 0, 5)]


def test_only_the_passage_side_is_truncated_and_the_query_is_repeated_per_pair():
    r = scorer()
    r.score("who directed it", PASSAGES)
    (call,) = r._tok.calls
    assert call["truncation"] == "only_second" and call["max"] == 12
    assert call["queries"] == ["who directed it"] * len(PASSAGES)


def test_scores_are_deterministic_and_independent_of_batching():
    a = scorer().score("q", PASSAGES)
    b = scorer().score("q", PASSAGES)
    c = scorer(batch_size=1, max_batch_tokens=10_000).score("q", PASSAGES)
    assert a == b == c
    # input order: reversing the input reverses the scores
    assert scorer().score("q", PASSAGES[::-1]) == a[::-1]


def test_same_pairs_always_form_the_same_batches():
    r1, r2 = scorer(), scorer()
    r1.score("q", PASSAGES)
    r2.score("q", PASSAGES)
    assert r1._model.batches == r2._model.batches


def test_a_pair_longer_than_the_token_budget_is_scored_alone_not_dropped():
    r = scorer(batch_size=4, max_batch_tokens=5, max_length=12)
    scores = r.score("q", ["w " * 20, "w", "w " * 9])
    assert all(s > 0 for s in scores)  # 0.0 would mean the pair never reached the model
    assert sorted(len(b) for b in r._model.batches) == [1, 1, 1]
