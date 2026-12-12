"""HHEM loader contract (threat model SC-14), without torch or the model files:

- both snapshots are verified (strict) before transformers or safetensors open anything;
- offline, local files only, never remote code (and no `trust_remote_code=True` anywhere
  in apps/ml/src);
- the weights map onto our model only if every tensor is accounted for;
- the prompt is upstream's, verbatim."""

import sys
import types
from pathlib import Path

import pytest

from rag_eval_ml import hhem
from rag_eval_ml import hub as hub_mod
from rag_eval_ml.pins import ALL_REPOS, FLAN_T5_BASE, HHEM

SRC = Path(hhem.__file__).resolve().parent


def test_prompt_is_upstreams_verbatim():
    # configuration_hhem_v2.py at de9a5e6b: HHEMv2Config.prompt
    assert hhem.PROMPT == (
        "<pad> Determine if the hypothesis is true given the premise?\n\n"
        "Premise: {text1}\n\nHypothesis: {text2}"
    )
    assert hhem.format_prompt("P.", "H.") == (
        "<pad> Determine if the hypothesis is true given the premise?\n\nPremise: P.\n\n"
        "Hypothesis: H."
    )


def test_pins_cover_weights_config_and_tokenizer_only():
    assert ALL_REPOS["hhem"] is HHEM and ALL_REPOS["flan-t5-base"] is FLAN_T5_BASE
    assert [f.path for f in HHEM.files] == ["model.safetensors"]  # no config.json/auto_map
    assert {f.path for f in FLAN_T5_BASE.files} == {
        "config.json",
        "tokenizer.json",
        "tokenizer_config.json",
        "special_tokens_map.json",
        "spiece.model",
    }
    f = HHEM.file("model.safetensors")
    assert (HHEM.revision, f.size, f.sha256) == (
        "de9a5e6ba9ba49531a022dba17e35ffeb2a6fad8",
        438_535_352,
        "634de18a38cf1e991c1acd0f7a9e0d30f7ea187fba42bb4798f862d3edd31e72",
    )
    assert FLAN_T5_BASE.revision == "7bcac572ce56db69c1ea7c8af255c5d7c9672fc2"
    assert HHEM.license_spdx == FLAN_T5_BASE.license_spdx == "Apache-2.0"


def test_no_remote_code_anywhere_in_src():
    offenders = [
        str(p.relative_to(SRC))
        for p in SRC.rglob("*.py")
        if "trust_remote_code=True" in p.read_text(encoding="utf-8").replace(" ", "")
    ]
    assert offenders == []


# --- state dict mapping ---------------------------------------------------------------


def _state(**extra):
    base = {
        "t5.transformer.shared.weight": "E",
        "t5.transformer.encoder.block.0.layer.0.SelfAttention.q.weight": "Q",
        "t5.classifier.weight": "W",
        "t5.classifier.bias": "B",
    }
    base.update(extra)
    return base


def test_prefixes_are_stripped_into_encoder_and_head():
    enc, head = hhem.split_state_dict(_state())
    assert enc == {"shared.weight": "E", "encoder.block.0.layer.0.SelfAttention.q.weight": "Q"}
    assert head == {"weight": "W", "bias": "B"}


def test_an_unexpected_tensor_is_refused():
    with pytest.raises(hhem.HhemLoadError, match="unexpected"):
        hhem.split_state_dict(_state(**{"t5.lm_head.weight": "X"}))


def test_a_missing_head_tensor_is_refused():
    state = _state()
    del state["t5.classifier.bias"]
    with pytest.raises(hhem.HhemLoadError, match="classifier"):
        hhem.split_state_dict(state)


def test_the_tied_embedding_is_filled_from_shared_or_checked_when_both_exist():
    eq = lambda a, b: a == b  # noqa: E731
    assert hhem.resolve_tied_embedding({"shared.weight": "E"}, eq) == {
        "shared.weight": "E",
        "encoder.embed_tokens.weight": "E",
    }
    filled = hhem.resolve_tied_embedding({"encoder.embed_tokens.weight": "E"}, eq)
    assert filled["shared.weight"] == "E"
    both = {"shared.weight": "E", "encoder.embed_tokens.weight": "E"}
    assert hhem.resolve_tied_embedding(both, eq) == both
    with pytest.raises(hhem.HhemLoadError, match="differ"):
        hhem.resolve_tied_embedding({"shared.weight": "E", "encoder.embed_tokens.weight": "F"}, eq)
    with pytest.raises(hhem.HhemLoadError, match="no input embedding"):
        hhem.resolve_tied_embedding({}, eq)


# --- loading order and flags (fake torch / transformers / safetensors) ------------------


@pytest.fixture
def fakes(monkeypatch, tmp_path):
    events = []

    class Cfg:
        d_model = 768

        @classmethod
        def from_pretrained(cls, path, **kw):
            events.append(("config", path, kw))
            return cls()

    class Tok:
        @classmethod
        def from_pretrained(cls, path, **kw):
            events.append(("tokenizer", path, kw))
            return cls()

    class Model:
        def eval(self):
            events.append(("eval",))
            return self

    torch = types.ModuleType("torch")
    torch.set_num_threads = lambda n: events.append(("threads", n))
    torch.manual_seed = lambda s: None
    transformers = types.ModuleType("transformers")
    transformers.T5Config = Cfg
    transformers.AutoTokenizer = Tok
    st = types.ModuleType("safetensors")
    st_torch = types.ModuleType("safetensors.torch")
    st_torch.load_file = lambda path: events.append(("load_file", path)) or {}
    for name, mod in (
        ("torch", torch),
        ("transformers", transformers),
        ("safetensors", st),
        ("safetensors.torch", st_torch),
    ):
        monkeypatch.setitem(sys.modules, name, mod)
    monkeypatch.setattr(hhem, "build_model", lambda cfg: Model())
    monkeypatch.setattr(hhem, "load_weights", lambda m, s: events.append(("load_weights",)))
    for var in ("HF_HUB_OFFLINE", "TRANSFORMERS_OFFLINE"):
        monkeypatch.setenv(var, "placeholder")
        monkeypatch.delenv(var)
    return types.SimpleNamespace(events=events, cache=tmp_path)


def test_a_tampered_snapshot_is_refused_before_anything_is_opened(fakes):
    for repo in (FLAN_T5_BASE, HHEM):
        for f in repo.files:
            p = hub_mod.local_path(fakes.cache, repo, f)
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_bytes(b"tampered")
    with pytest.raises(hub_mod.IntegrityError):
        hhem.HhemScorer(fakes.cache)
    assert [e[0] for e in fakes.events if e[0] != "threads"] == []


def test_verified_offline_local_files_and_no_remote_code(fakes, monkeypatch):
    import os

    verified = []
    monkeypatch.setattr(
        hub_mod,
        "verify_repo",
        lambda cache, repo: verified.append(repo.repo) or hub_mod.repo_dir(cache, repo),
    )
    monkeypatch.setattr(
        hub_mod, "verified_path", lambda cache, repo, path: hub_mod.local_path(cache, repo, path)
    )
    s = hhem.HhemScorer(fakes.cache, threads=3)
    assert verified == [FLAN_T5_BASE.repo, HHEM.repo]
    kinds = [e[0] for e in fakes.events]
    assert kinds.index("config") < kinds.index("load_file") < kinds.index("load_weights")
    flan = str(hub_mod.repo_dir(fakes.cache, FLAN_T5_BASE))
    tok = next(e for e in fakes.events if e[0] == "tokenizer")
    cfg = next(e for e in fakes.events if e[0] == "config")
    assert tok[1] == cfg[1] == flan
    assert tok[2] == {"local_files_only": True, "trust_remote_code": False}
    assert cfg[2] == {"local_files_only": True}
    (load,) = [e for e in fakes.events if e[0] == "load_file"]
    assert load[1].endswith(f"{HHEM.revision}/model.safetensors")
    assert ("threads", 3) in fakes.events and ("eval",) in fakes.events
    assert os.environ["HF_HUB_OFFLINE"] == "1" and os.environ["TRANSFORMERS_OFFLINE"] == "1"
    assert s.revision_info["loader"].startswith("own")
    assert s.revision_info["artifact_sha256"] == HHEM.file("model.safetensors").sha256
