"""HHEM parity (threat model SC-14): our loader (rag_eval_ml.hhem, no remote code) gives
the scores of the upstream remote-code path, recorded once in `tests/data/hhem_parity.json`
(how: docs/lessons.md, 2026-12-12). No upstream code runs here. Needs the ml-cli venv and
the pinned files (`ml fetch --what hhem flan-t5-base`).

Measured when the fixture was made (dev machine, 4 threads): max |diff| 1.2e-7 one pair
at a time, 3.6e-7 for batches of 8. The tolerance is 1e-5, as the threat model asks.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from rag_eval_ml.hhem import HhemScorer

from ..conftest import models_dir

pytestmark = [pytest.mark.cli, pytest.mark.models]

FIXTURE = Path(__file__).resolve().parents[1] / "data" / "hhem_parity.json"

# Printed on the model card at the pinned commit ("Expected output" of the pipeline
# example), i.e. computed by Vectara on their machine: an independent check of the first
# seven pairs, with a looser tolerance for other hardware and library versions.
CARD_SCORES = [
    0.011061512865126133,
    0.6473632454872131,
    0.1290171593427658,
    0.8969419002532959,
    0.18462494015693665,
    0.005031010136008263,
    0.05432349815964699,
]
CARD_TOLERANCE = 1e-4


@pytest.fixture(scope="module")
def fixture():
    return json.loads(FIXTURE.read_text(encoding="utf-8"))


@pytest.fixture(scope="module")
def scorer():
    return HhemScorer(models_dir(), threads=4)


def _pairs(fx):
    return [(p["premise"], p["hypothesis"]) for p in fx["pairs"]]


def test_the_fixture_was_made_with_the_pinned_revisions(fixture):
    from rag_eval_ml.pins import FLAN_T5_BASE, HHEM

    ref = fixture["reference"]
    assert ref["hhem"]["revision"] == HHEM.revision
    # upstream code loads flan-t5-base unpinned; it resolved to our pin that day
    assert ref["resolved_revisions"][FLAN_T5_BASE.repo] == [FLAN_T5_BASE.revision]
    assert len(fixture["pairs"]) == 20
    assert fixture["tolerance_abs"] == 1e-5


def test_tokenization_matches_the_upstream_path(fixture, scorer):
    assert [scorer.n_tokens(p, h) for p, h in _pairs(fixture)] == [
        p["n_tokens"] for p in fixture["pairs"]
    ]
    assert max(p["n_tokens"] for p in fixture["pairs"]) > 512  # no truncation, as upstream


def test_scores_one_pair_at_a_time_match_the_upstream_scores(fixture, scorer):
    ours = scorer.score(_pairs(fixture))
    ref = [p["score_single"] for p in fixture["pairs"]]
    diffs = [abs(a - b) for a, b in zip(ours, ref, strict=True)]
    print(f"hhem parity, batch 1: max |diff| {max(diffs):.3e}")
    assert max(diffs) < fixture["tolerance_abs"]


def test_batched_scores_match_the_upstream_batched_scores(fixture):
    batched = HhemScorer(models_dir(), threads=4, batch_size=8)
    ours = batched.score(_pairs(fixture))
    for key in ("score_batched", "score_single"):
        ref = [p[key] for p in fixture["pairs"]]
        diffs = [abs(a - b) for a, b in zip(ours, ref, strict=True)]
        print(f"hhem parity, batch 8 vs {key}: max |diff| {max(diffs):.3e}")
        assert max(diffs) < fixture["tolerance_abs"]


def test_the_model_card_examples_give_the_published_scores(fixture, scorer):
    ours = scorer.score(_pairs(fixture)[:7])
    assert [p["source"] for p in fixture["pairs"][:7]] == ["model card README example"] * 7
    assert max(abs(a - b) for a, b in zip(ours, CARD_SCORES, strict=True)) < CARD_TOLERANCE
