"""Every downloaded file, pinned by full commit SHA and sha256 (threat model SC-4).

The sha256 of LFS files comes from the Hub API at pin time and is re-checked after
download; the small non-LFS files were downloaded once and hashed. `fetch` refuses any
file whose sha256 differs, and loaders verify again before reading (SC-5).

Torch models are loaded from `model.safetensors` only: no `.bin` (pickle) file is pinned,
so none can be downloaded or loaded.

This file is the cache key of the CI model cache (`hashFiles(...)` in ci.yml).
"""

from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class PinnedFile:
    path: str  # path inside the repo
    size: int
    sha256: str


@dataclass(frozen=True)
class PinnedRepo:
    repo: str
    repo_type: str  # "model" or "dataset"
    revision: str  # full 40-hex commit SHA, never a branch or tag
    license_spdx: str
    files: tuple[PinnedFile, ...]

    def file(self, path: str) -> PinnedFile:
        for f in self.files:
            if f.path == path:
                return f
        raise KeyError(f"{path} is not pinned for {self.repo}")


HOTPOTQA = PinnedRepo(
    repo="hotpotqa/hotpot_qa",
    repo_type="dataset",
    revision="1908d6afbbead072334abe2965f91bd2709910ab",
    license_spdx="CC-BY-SA-4.0",
    files=(
        PinnedFile(
            "distractor/validation-00000-of-00001.parquet",
            27452575,
            "c20b638ca82b21d04fe12e14ff417ad05153d4d215a65de54497fca4e972f7c6",
        ),
    ),
)
HOTPOTQA_PARQUET = "distractor/validation-00000-of-00001.parquet"

BGE_SMALL = PinnedRepo(
    repo="BAAI/bge-small-en-v1.5",
    repo_type="model",
    revision="5c38ec7c405ec4b44b94cc5a9bb96e735b38267a",
    license_spdx="MIT",
    files=(
        PinnedFile(
            "onnx/model.onnx",
            133093490,
            "828e1496d7fabb79cfa4dcd84fa38625c0d3d21da474a00f08db0f559940cf35",
        ),
        PinnedFile(
            "model.safetensors",
            133466304,
            "3c9f31665447c8911517620762200d2245a2518d6e7208acc78cd9db317e21ad",
        ),
        PinnedFile(
            "tokenizer.json",
            711396,
            "d241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66",
        ),
        PinnedFile(
            "config.json", 743, "094f8e891b932f2000c92cfc663bac4c62069f5d8af5b5278c4306aef3084750"
        ),
        PinnedFile(
            "tokenizer_config.json",
            366,
            "9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3",
        ),
        PinnedFile(
            "special_tokens_map.json",
            125,
            "b6d346be366a7d1d48332dbc9fdf3bf8960b5d879522b7799ddba59e76237ee3",
        ),
        PinnedFile(
            "vocab.txt", 231508, "07eced375cec144d27c900241f3e339478dec958f92fddbc551f295c992038a3"
        ),
        PinnedFile(
            "modules.json", 349, "84e40c8e006c9b1d6c122e02cba9b02458120b5fb0c87b746c41e0207cf642cf"
        ),
        PinnedFile(
            "sentence_bert_config.json",
            52,
            "84e39fda68ccbff05bfa723ae9c0e70e23e2ec373b76e0f8c6e71af72a693cbf",
        ),
        PinnedFile(
            "config_sentence_transformers.json",
            124,
            "940d5f50db195fa6e5e6a4f122c095f77880de259d74b14a65779ed48bdd7c56",
        ),
        PinnedFile(
            "1_Pooling/config.json",
            190,
            "d1caf60c96f5fba2157c0c26b76d80818fad6cf0b8eb5e73ec372ff9818eba5c",
        ),
    ),
)

GRANITE_EMBED_SMALL_R2 = PinnedRepo(
    repo="ibm-granite/granite-embedding-small-english-r2",
    repo_type="model",
    revision="2ab6fa8ea2d674564defd37171ae19079b864b33",
    license_spdx="Apache-2.0",
    files=(
        PinnedFile(
            "model.safetensors",
            95332048,
            "dcbfaf2ee50d358763cbc0c08e5b045ecbf6aeb02dc0e86ffb910029bf9ebb5f",
        ),
        PinnedFile(
            "tokenizer.json",
            3583228,
            "6c8aaa9a542084f2457eab775d4eeb51f92a70c0fd9de28d5edb0ddec3c08d30",
        ),
        PinnedFile(
            "config.json", 1315, "154518e6452854eb11123ce433d165f2773437aa0f36935d2204249b2c327198"
        ),
        PinnedFile(
            "tokenizer_config.json",
            20836,
            "c16f1b07f93d05be753ec0acf8cb511d895a8bdb09669f6b156df81e3f96c2eb",
        ),
        PinnedFile(
            "special_tokens_map.json",
            694,
            "ea97ecdbcc73713039d8d64dbb05e3689495c96657fbd9a18f5bed381be81049",
        ),
        PinnedFile(
            "modules.json", 230, "0580fad756940809b1bc064ce1e7c1275c8b0dd80869562fe0abeb6f7059cb97"
        ),
        PinnedFile(
            "sentence_bert_config.json",
            55,
            "23aa234ef6021d513cdf56947c07aaa6977000d85dcd1fd423f650b3382a39ca",
        ),
        PinnedFile(
            "1_Pooling/config.json",
            191,
            "7fae3727656cff4a760964a58f1e4b31695c97c75d2e26346df32a87d494bbca",
        ),
    ),
)

# Cross-encoder reranker for the offline `hybrid_rerank` config (ADR-027: ml-cli only,
# never in ml-serve or its lock). ModernBertForSequenceClassification, one logit per
# (query, passage) pair; loaded from model.safetensors with no remote code. Small files
# were downloaded at this revision and hashed; the safetensors sha256 is the Hub's LFS oid.
GRANITE_RERANKER_R2 = PinnedRepo(
    repo="ibm-granite/granite-embedding-reranker-english-r2",
    repo_type="model",
    revision="d09d3d6971b689bf9c23839e45a470874d46e13a",
    license_spdx="Apache-2.0",
    files=(
        PinnedFile(
            "model.safetensors",
            598436708,
            "e72c8f7087dbfbdbfb9d75077f7b7b05b01b459730f735b468cbde71d66090e6",
        ),
        PinnedFile(
            "tokenizer.json",
            3583486,
            "39bc3f741c62ba10b6f412f2bfaf2ee0e3241bd3801c3a056bb4e0dbdabcf416",
        ),
        PinnedFile(
            "config.json", 1527, "bcefb1b941a5860a41cfe83a527cf50172cc59cd2b6275b67cbd228b02a9e12f"
        ),
        PinnedFile(
            "tokenizer_config.json",
            21032,
            "fd514e3fd112962cfd80ee86828cc970dfdfa2b8176eb5a469d200b241c656b5",
        ),
        PinnedFile(
            "special_tokens_map.json",
            694,
            "ea97ecdbcc73713039d8d64dbb05e3689495c96657fbd9a18f5bed381be81049",
        ),
    ),
)

# Generator tokenizer only (for chunk.n_tokens_gen; the GGUF is GRANITE_GEN_GGUF below).
GRANITE_GEN_TOKENIZER = PinnedRepo(
    repo="ibm-granite/granite-4.0-micro",
    repo_type="model",
    revision="56111ae135df9c53a78c99028e7bc24035a9e979",
    license_spdx="Apache-2.0",
    files=(
        PinnedFile(
            "tokenizer.json",
            7153421,
            "e2bad66439538cb4d5a7580680932432ed9ece9d3b8577e675512bdf11599253",
        ),
    ),
)

# The generator GGUF served by the `llm` service (ADR-028, threat model SC-13). Size and
# sha256 are the Hub's LFS metadata at this commit (checked against the Hub API
# 2026-12-10); license apache-2.0 on the card at this commit. ~2.1 GB, so it is NOT part
# of `fetch --what all`: `llm-init` fetches it alone (`--what gen`) into its own `gguf`
# volume, which llm mounts read-only.
GRANITE_GEN_GGUF = PinnedRepo(
    repo="ibm-granite/granite-4.0-micro-GGUF",
    repo_type="model",
    revision="55cded3dcb8ab9f0fdd5373f4e960ffb7fda1c61",
    license_spdx="Apache-2.0",
    files=(
        PinnedFile(
            "granite-4.0-micro-Q4_K_M.gguf",
            2099502528,
            "97c417dcc0534b0737c74016fb2af083cb17c3b51eaac621192d23961b7024eb",
        ),
    ),
)
GEN_GGUF_FILE = "granite-4.0-micro-Q4_K_M.gguf"

# HHEM-2.1-Open faithfulness classifier for the generation eval (ml-cli only, threat model
# SC-14, Hamza 2026-12-10: own loader, no remote code). Only the weights are pinned: the
# repo's config.json carries an `auto_map` to its own Python files, which we never
# download or run. 113 tensors under `t5.transformer.*` and `t5.classifier.*`
# (safetensors, no pickle). Size and sha256 are the Hub's LFS metadata at this commit
# (checked against the Hub API 2026-12-12); license apache-2.0 on the card at this commit;
# not gated (anonymous download).
HHEM = PinnedRepo(
    repo="vectara/hallucination_evaluation_model",
    repo_type="model",
    revision="de9a5e6ba9ba49531a022dba17e35ffeb2a6fad8",
    license_spdx="Apache-2.0",
    files=(
        PinnedFile(
            "model.safetensors",
            438535352,
            "634de18a38cf1e991c1acd0f7a9e0d30f7ea187fba42bb4798f862d3edd31e72",
        ),
    ),
)

# HHEM's foundation: only the architecture config and the tokenizer (HHEM's safetensors
# holds every weight, so flan-t5-base's own 990 MB weights are not needed). The upstream
# HHEM code loads these from `google/flan-t5-base` without a revision; we pin the commit
# that was `main` on 2026-12-12. Small files downloaded at this revision and hashed;
# spiece.model's sha256 equals the Hub's LFS oid.
FLAN_T5_BASE = PinnedRepo(
    repo="google/flan-t5-base",
    repo_type="model",
    revision="7bcac572ce56db69c1ea7c8af255c5d7c9672fc2",
    license_spdx="Apache-2.0",
    files=(
        PinnedFile(
            "config.json", 1404, "7c1853dbfa0e4aac093eb109a358b6ab25fe86b7c15185a91322f0ed26f0f940"
        ),
        PinnedFile(
            "tokenizer.json",
            2424064,
            "fe2ebbbbde2985be723e0ce18217853e4020c5e9d35bd07be2c27ab9d3ead57a",
        ),
        PinnedFile(
            "tokenizer_config.json",
            2537,
            "4c55124402e4ce48c7125d04b9af152a125eda9e7c80829f8f99f2ec69f3f68d",
        ),
        PinnedFile(
            "special_tokens_map.json",
            2201,
            "5c87151ef0f72a99d1f766a4c418bd2a1f90aaa30a8e22fe5eca9641daebb64f",
        ),
        PinnedFile(
            "spiece.model",
            791656,
            "d60acb128cf7b7f2536e8f38a5b18a05535c9e14c7a355904270e15b0945ea86",
        ),
    ),
)

ALL_REPOS: dict[str, PinnedRepo] = {
    "dataset": HOTPOTQA,
    "bge": BGE_SMALL,
    "granite": GRANITE_EMBED_SMALL_R2,
    "gen-tokenizer": GRANITE_GEN_TOKENIZER,
    "reranker": GRANITE_RERANKER_R2,
    "hhem": HHEM,
    "flan-t5-base": FLAN_T5_BASE,
    "gen": GRANITE_GEN_GGUF,
}

# What `fetch --what all` downloads: everything except the generator GGUF, which has its
# own volume and its own one-shot (llm-init).
FETCH_ALL: tuple[str, ...] = tuple(name for name in ALL_REPOS if name != "gen")
