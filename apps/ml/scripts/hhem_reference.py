"""ONE-OFF reference for the HHEM parity fixture. Runs UPSTREAM REMOTE CODE.

Never run this on the dev machine's Python, in ml-cli, or in CI. It exists so the
committed fixture `tests/data/hhem_parity.json` can be regenerated the same way, in a
throwaway container with no credentials, no repo mount and no Docker socket
(docs/lessons.md, 2026-12-12 HHEM entry, has the exact command):

    docker run --rm --read-only --tmpfs /tmp --user 65534:65534 --cap-drop ALL \
      --security-opt no-new-privileges:true -e HF_HOME=/tmp/hf \
      -v <dir with this script and pairs.json>:/in:ro -v <empty out dir>:/out \
      --entrypoint python rag-eval-lab-m4/ml-cli:dev -I /in/hhem_reference.py \
      /in/pairs.json /out/reference.json

It loads `vectara/hallucination_evaluation_model` at the pinned commit with
`trust_remote_code=True` (the official path from the model card), which itself downloads
`google/flan-t5-base` at `main`. The script records which flan-t5-base commit that
resolved to, so the fixture says what it was compared with. Scores are computed twice:
one pair per `predict` call, and all pairs in one `predict` call (padded batch), because
padding changes the floats slightly.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

HHEM_REPO = "vectara/hallucination_evaluation_model"
HHEM_REVISION = "de9a5e6ba9ba49531a022dba17e35ffeb2a6fad8"


def main(pairs_path: str, out_path: str) -> int:
    import torch
    import transformers
    from huggingface_hub import scan_cache_dir
    from transformers import AutoModelForSequenceClassification

    torch.set_num_threads(4)
    pairs = [tuple(p) for p in json.loads(Path(pairs_path).read_text(encoding="utf-8"))["pairs"]]
    model = AutoModelForSequenceClassification.from_pretrained(
        HHEM_REPO,
        revision=HHEM_REVISION,
        trust_remote_code=True,  # the point of this script: the upstream path
    )
    model.eval()
    single = [float(model.predict([p])[0]) for p in pairs]
    batched = [float(x) for x in model.predict(pairs)]
    tok = model.tokenzier  # (sic) upstream attribute name
    n_tokens = [len(tok(model.prompt.format(text1=p, text2=h))["input_ids"]) for p, h in pairs]
    resolved = {
        repo.repo_id: sorted(rev.commit_hash for rev in repo.revisions)
        for repo in scan_cache_dir().repos
    }
    out = {
        "hhem": {"repo": HHEM_REPO, "revision": HHEM_REVISION},
        "resolved_revisions": resolved,
        "versions": {"torch": torch.__version__, "transformers": transformers.__version__},
        "threads": 4,
        "scores_single": single,
        "scores_batched": batched,
        "n_tokens": n_tokens,
    }
    Path(out_path).write_text(json.dumps(out, indent=2) + "\n", encoding="utf-8")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1], sys.argv[2]))
