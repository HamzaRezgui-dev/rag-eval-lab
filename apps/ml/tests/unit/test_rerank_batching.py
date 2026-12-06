"""CrossEncoderReranker.score batching (rerank.py) with a fake tokenizer and model: pairs are
truncated, sorted by length into token-bounded batches, and scores come back in input
order. The first version padded rank-ordered batches to the longest pair (2.1 pairs/s)."""

import contextlib
import types

from rag_eval_ml.rerank import CrossEncoderReranker


class FakeTensor(list):
    def view(self, *_):
        return self

    def float(self):
        return self


class FakeTok:
    def __call__(self, queries, passages, truncation, max_length):
        ids = [[0] * min(max_length, 2 + len(p.split())) for p in passages]
        return {"input_ids": ids, "attention_mask": [[1] * len(x) for x in ids]}

    def pad(self, features, return_tensors):
        width = max(len(f["input_ids"]) for f in features)
        return {"lengths": [len(f["input_ids"]) for f in features], "width": width}


class FakeModel:
    def __init__(self):
        self.batches = []

    def __call__(self, lengths, width):
        self.batches.append((lengths, width))
        return types.SimpleNamespace(logits=FakeTensor(float(n) for n in lengths))


def reranker(batch_size=4, max_batch_tokens=40, max_length=12):
    r = CrossEncoderReranker.__new__(CrossEncoderReranker)
    r._tok, r._model = FakeTok(), FakeModel()
    r._torch = types.SimpleNamespace(inference_mode=contextlib.nullcontext)
    r.batch_size, r.max_batch_tokens, r.max_length = batch_size, max_batch_tokens, max_length
    return r


def test_scores_come_back_in_input_order():
    r = reranker()
    passages = ["a " * 9, "b", "c " * 3, "d " * 30, "e " * 2]
    scores = r.score("q", passages)
    # fake score = token length (2 + words, capped at max_length 12)
    assert scores == [11.0, 3.0, 5.0, 12.0, 4.0]


def test_batches_are_length_sorted_and_bounded_by_count_and_padded_tokens():
    r = reranker()
    r.score("q", [f"{'w ' * n}" for n in (9, 1, 3, 30, 2, 2, 1, 5)])
    lengths = [n for b, _ in r._model.batches for n in b]
    assert lengths == sorted(lengths)  # short pairs never wait in a long pair's padding
    for b, width in r._model.batches:
        assert len(b) <= 4 and width * len(b) <= 40
    assert max(w for _, w in r._model.batches) <= 12  # truncated to max_length


def test_empty_input():
    assert reranker().score("q", []) == []
