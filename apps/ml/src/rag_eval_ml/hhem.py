"""HHEM-2.1-Open faithfulness scores with our own loader: no remote code (ml-cli only).

Threat model SC-14, Hamza's answer of 2026-12-10: the upstream repo
(`vectara/hallucination_evaluation_model`, Apache-2.0) ships `configuration_hhem_v2.py`
and `modeling_hhem_v2.py`, which transformers' Auto classes execute when remote code is
enabled, and which download `google/flan-t5-base` without a revision. We run none of it. This
module re-implements the few lines that matter, adapted from `modeling_hhem_v2.py` and
`configuration_hhem_v2.py` at commit de9a5e6ba9ba49531a022dba17e35ffeb2a6fad8
(Copyright Vectara, Apache License 2.0):

- the model is flan-t5-base's encoder (transformers' own `T5EncoderModel`, built from
  the pinned flan-t5-base `config.json`) plus a linear head on every token, of which only
  the first token's logits are used (upstream: `T5ForTokenClassification`, then
  `logits[:, 0, :]`). The head is written here (`HhemModel`), not taken from upstream;
- weights: HHEM's `model.safetensors` (pinned sha256), keys `t5.transformer.*` and
  `t5.classifier.*`, loaded with `strict=True` after the prefix is stripped; the tied
  input embedding (`encoder.embed_tokens` = `shared`) is handled explicitly;
- tokenizer: the pinned flan-t5-base files, offline, `trust_remote_code=False`;
- prompt: `PROMPT`, copied verbatim from `HHEMv2Config.prompt`; no truncation (upstream
  does not truncate; T5's relative positions accept any length);
- score = softmax(logits[:, 0, :])[:, 1], the probability of label 1 "consistent"
  (`id2label` in the upstream config.json).

Parity with the upstream code path is checked against a committed fixture
(`tests/data/hhem_parity.json`, generated once in an isolated container, see
docs/lessons.md) by `tests/cli/test_hhem_parity.py`. CI never runs upstream code.

Batching (like rerank.py): prompts are tokenized once, ordered by (length, input
position) and cut into batches bounded by count and padded tokens; scores come back in
input order. Padding changes float results slightly (measured in the parity test), so
`batch_size=1` reproduces the upstream single-pair scores most closely. It is also the
default because it was faster: on the 20 parity pairs (34 to 1,530 tokens, 4 threads,
dev machine, 2026-12-12) one pair at a time took 5.3 s, batches of up to 8 took 15.4 s.
"""

from __future__ import annotations

import os
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any

from rag_eval_ml import hub
from rag_eval_ml.pins import FLAN_T5_BASE, HHEM

# Verbatim from HHEMv2Config.prompt (configuration_hhem_v2.py at the pinned commit).
PROMPT = (
    "<pad> Determine if the hypothesis is true given the premise?\n\n"
    "Premise: {text1}\n\nHypothesis: {text2}"
)
WEIGHTS_FILE = "model.safetensors"
NUM_LABELS = 2  # 0 hallucinated, 1 consistent
CONSISTENT = 1
ENCODER_PREFIX = "t5.transformer."
HEAD_PREFIX = "t5.classifier."
TIED_KEY = "encoder.embed_tokens.weight"
SHARED_KEY = "shared.weight"
DEFAULT_BATCH = 1
MAX_BATCH_TOKENS = 8192


class HhemLoadError(ValueError):
    """The weights file does not have exactly the tensors our model expects."""


def format_prompt(premise: str, hypothesis: str) -> str:
    return PROMPT.format(text1=premise, text2=hypothesis)


def split_state_dict(state: Mapping[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
    """HHEM's flat state dict -> (encoder state, head state). Any key outside the two
    known prefixes is refused (an unexpected tensor means a different model)."""
    encoder: dict[str, Any] = {}
    head: dict[str, Any] = {}
    unexpected: list[str] = []
    for key, tensor in state.items():
        if key.startswith(ENCODER_PREFIX):
            encoder[key[len(ENCODER_PREFIX) :]] = tensor
        elif key.startswith(HEAD_PREFIX):
            head[key[len(HEAD_PREFIX) :]] = tensor
        else:
            unexpected.append(key)
    if unexpected:
        raise HhemLoadError(f"unexpected tensors in the HHEM weights: {sorted(unexpected)[:5]}")
    if set(head) != {"weight", "bias"}:
        raise HhemLoadError(f"classifier head tensors {sorted(head)} != ['bias', 'weight']")
    return encoder, head


def resolve_tied_embedding(encoder: dict[str, Any], equal) -> dict[str, Any]:
    """T5 ties the encoder's input embedding to `shared`. A file may hold one or both;
    both must then be identical (`equal(a, b)`, torch.equal in practice)."""
    shared = encoder.get(SHARED_KEY)
    tied = encoder.get(TIED_KEY)
    if shared is None and tied is None:
        raise HhemLoadError("the HHEM weights have no input embedding")
    if shared is not None and tied is not None and not equal(shared, tied):
        raise HhemLoadError(f"{SHARED_KEY} and {TIED_KEY} differ in the HHEM weights")
    out = dict(encoder)
    out.setdefault(SHARED_KEY, tied)
    out.setdefault(TIED_KEY, shared)
    return out


def build_model(config: Any):
    """flan-t5-base encoder + our classification head (torch imported lazily)."""
    import torch
    from transformers import T5EncoderModel

    class HhemModel(torch.nn.Module):
        def __init__(self) -> None:
            super().__init__()
            self.encoder = T5EncoderModel(config)
            self.classifier = torch.nn.Linear(config.d_model, NUM_LABELS)

        def forward(self, input_ids, attention_mask):
            hidden = self.encoder(input_ids=input_ids, attention_mask=attention_mask)[0]
            # Upstream applies the head to every token, then keeps token 0; the head is
            # per token, so applying it to token 0 only gives the same numbers.
            return self.classifier(hidden[:, 0, :])

    return HhemModel()


def load_weights(model: Any, state: Mapping[str, Any]) -> None:
    """strict=True on both parts: a missing or an extra tensor raises."""
    import torch

    encoder, head = split_state_dict(state)
    encoder = resolve_tied_embedding(encoder, torch.equal)
    try:
        model.encoder.load_state_dict(encoder, strict=True)
        model.classifier.load_state_dict(head, strict=True)
    except RuntimeError as exc:  # torch reports missing/unexpected keys and bad shapes
        raise HhemLoadError(str(exc).splitlines()[0]) from exc
    emb = model.encoder.get_input_embeddings().weight
    if not torch.equal(emb, model.encoder.encoder.embed_tokens.weight):
        raise HhemLoadError("encoder input embedding is not the loaded shared embedding")


class HhemScorer:
    def __init__(
        self,
        cache: Path,
        threads: int = 1,
        batch_size: int = DEFAULT_BATCH,
        max_batch_tokens: int = MAX_BATCH_TOKENS,
    ):
        os.environ.setdefault("HF_HUB_OFFLINE", "1")
        os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
        import torch
        from safetensors.torch import load_file
        from transformers import AutoTokenizer, T5Config

        torch.set_num_threads(threads)
        # Strict: every pinned file verified, and no unpinned file in either snapshot.
        flan_dir = hub.verify_repo(cache, FLAN_T5_BASE)
        hub.verify_repo(cache, HHEM)
        weights = hub.verified_path(cache, HHEM, WEIGHTS_FILE)
        self._torch = torch
        self.threads = threads
        self.batch_size = batch_size
        self.max_batch_tokens = max_batch_tokens
        config = T5Config.from_pretrained(str(flan_dir), local_files_only=True)
        self._tok = AutoTokenizer.from_pretrained(
            str(flan_dir), local_files_only=True, trust_remote_code=False
        )
        torch.manual_seed(0)  # random init is overwritten by load_weights; fixed anyway
        model = build_model(config)
        load_weights(model, load_file(str(weights)))
        self._model = model.eval()
        self.revision_info: dict[str, Any] = {
            "hf_repo": HHEM.repo,
            "hf_revision": HHEM.revision,
            "artifact": WEIGHTS_FILE,
            "artifact_sha256": HHEM.file(WEIGHTS_FILE).sha256,
            "foundation": {"hf_repo": FLAN_T5_BASE.repo, "hf_revision": FLAN_T5_BASE.revision},
            "loader": "own (rag_eval_ml.hhem), no remote code",
            "runtime": "torch-fp32",
            "batch_size": batch_size,
            "max_batch_tokens": max_batch_tokens,
        }

    def n_tokens(self, premise: str, hypothesis: str) -> int:
        return len(self._tok(format_prompt(premise, hypothesis))["input_ids"])

    def score(self, pairs: Sequence[tuple[str, str]]) -> list[float]:
        """P(consistent) per (premise, hypothesis), in input order."""
        from rag_eval_ml.embed import token_budget_batches

        if not pairs:
            return []
        torch = self._torch
        enc = self._tok([format_prompt(p, h) for p, h in pairs])
        lengths = [len(ids) for ids in enc["input_ids"]]
        order = sorted(range(len(pairs)), key=lambda i: (lengths[i], i))
        batches = token_budget_batches(
            order, [lengths[i] for i in order], self.batch_size, self.max_batch_tokens
        )
        out = [0.0] * len(pairs)
        with torch.inference_mode():
            for batch in batches:
                features = [{k: enc[k][i] for k in ("input_ids", "attention_mask")} for i in batch]
                padded = self._tok.pad(features, return_tensors="pt")
                logits = self._model(padded["input_ids"], padded["attention_mask"])
                probs = torch.softmax(logits.float(), dim=-1)[:, CONSISTENT]
                for i, v in zip(batch, probs, strict=True):
                    out[i] = float(v)
        return out
