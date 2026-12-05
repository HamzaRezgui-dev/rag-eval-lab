# Attribution and license of the data in this folder

The files in this folder (`hotpotqa_distractor_validation_ci.jsonl`, `manifest.json`)
are **not** covered by the project's code license (MIT). They are licensed under
**Creative Commons Attribution-ShareAlike 4.0 International (CC BY-SA 4.0)**:
https://creativecommons.org/licenses/by-sa/4.0/

## Source

- Dataset: HotpotQA (Zhilin Yang, Peng Qi, Saizheng Zhang, Yoshua Bengio, William W.
  Cohen, Ruslan Salakhutdinov, Christopher D. Manning. "HotpotQA: A Dataset for Diverse,
  Explainable Multi-hop Question Answering". EMNLP 2018). Project page:
  https://hotpotqa.github.io
- Copy used: Hugging Face dataset `hotpotqa/hotpot_qa`, config `distractor`, split
  `validation`, file `distractor/validation-00000-of-00001.parquet` at commit
  `1908d6afbbead072334abe2965f91bd2709910ab` (sha256 of the file:
  `c20b638ca82b21d04fe12e14ff417ad05153d4d215a65de54497fca4e972f7c6`).
  https://huggingface.co/datasets/hotpotqa/hotpot_qa
- Paragraph text inside HotpotQA comes from English Wikipedia (CC BY-SA). Each paragraph
  title is a Wikipedia article title: https://en.wikipedia.org/wiki/<title>

## Attribution text (also shown in the UI footer)

Questions and paragraphs from HotpotQA (Yang et al., 2018), licensed CC BY-SA 4.0;
paragraph text from Wikipedia, CC BY-SA. Modified: paragraphs deduplicated and merged
into a single pool.

## Changes made

- Selected 100 of the 7,405 validation questions (deterministic subset, rule and seed in
  `manifest.json`). Rows are otherwise unchanged and serialized as JSON Lines.
- At ingest time the paragraphs of all selected questions are deduplicated and merged
  into one pool.

## ShareAlike

If you redistribute this data or a modified version of it, you must do so under
CC BY-SA 4.0 (or a compatible license) and keep this attribution.
