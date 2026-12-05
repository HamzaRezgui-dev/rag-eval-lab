"""CI parity test (ADR-027): bge on ONNX Runtime fp32 == sentence-transformers on torch.

Same pinned revision, same input strings (prefix added by our code), CLS pooling and L2
normalization on both sides. Fixture texts: documents and questions of the committed ci
fixture. Needs the ml-cli venv and the pinned bge files (`ml fetch --what bge`).
"""

from __future__ import annotations

import numpy as np
import pytest

from rag_eval_ml.adapters.hotpotqa import HotpotQAAdapter
from rag_eval_ml.embedders.onnx_embedder import OnnxEmbedder
from rag_eval_ml.embedders.registry import BGE, document_text
from rag_eval_ml.embedders.torch_embedder import TorchEmbedder
from rag_eval_ml.ingest import load_ci_fixture

from ..conftest import models_dir

pytestmark = [pytest.mark.cli, pytest.mark.models]

THRESHOLD = 0.9999
N_DOCS = 96
N_QUESTIONS = 48


@pytest.fixture(scope="module")
def texts(fixtures_dir):
    recs = load_ci_fixture(fixtures_dir).records
    ad = HotpotQAAdapter(recs)
    docs = sorted(ad.documents(), key=lambda d: d.external_ref)[:N_DOCS]
    questions = [q.text for q in ad.questions()][:N_QUESTIONS]
    return [document_text(d.title, d.text) for d in docs], questions


@pytest.fixture(scope="module")
def embedders():
    return OnnxEmbedder(models_dir(), BGE, threads=4), TorchEmbedder(models_dir(), BGE, threads=4)


def _cos(a: np.ndarray, b: np.ndarray) -> np.ndarray:
    return np.sum(a * b, axis=1) / (np.linalg.norm(a, axis=1) * np.linalg.norm(b, axis=1))


def test_documents_match(texts, embedders):
    onnx, st = embedders
    docs, _ = texts
    a = np.vstack([onnx.embed_documents(docs[i : i + 16]) for i in range(0, len(docs), 16)])
    b = np.vstack([st.embed_documents(docs[i : i + 16]) for i in range(0, len(docs), 16)])
    cos = _cos(a, b)
    print(f"documents: n={len(cos)} min cosine={cos.min():.8f} mean={cos.mean():.8f}")
    assert a.shape == b.shape == (len(docs), 384)
    assert cos.min() > THRESHOLD


def test_queries_match(texts, embedders):
    onnx, st = embedders
    _, questions = texts
    a = np.vstack([onnx.embed_queries([q]) for q in questions])
    b = np.vstack([st.embed_queries([q]) for q in questions])
    cos = _cos(a, b)
    print(f"queries: n={len(cos)} min cosine={cos.min():.8f} mean={cos.mean():.8f}")
    assert cos.min() > THRESHOLD


def test_onnx_vectors_are_unit_length_and_batch_independent(texts, embedders):
    onnx, _ = embedders
    docs, _ = texts
    batch = onnx.embed_documents(docs[:16])
    single = np.vstack([onnx.embed_documents([d]) for d in docs[:16]])
    assert np.allclose(np.linalg.norm(batch, axis=1), 1.0, atol=1e-5)
    assert _cos(batch, single).min() > THRESHOLD


def test_token_counts_agree_between_runtimes(texts, embedders):
    onnx, st = embedders
    docs, questions = texts
    assert onnx.count_tokens(docs + questions) == st.count_tokens(docs + questions)
