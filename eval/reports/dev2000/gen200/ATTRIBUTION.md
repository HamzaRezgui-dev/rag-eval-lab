# Attribution and license of the data in this folder

The files here contain HotpotQA question ids, gold answers and (in `relevance-gate.json`)
no dataset text beyond the committed off-topic asks; `raw-*.jsonl` and `gen-*.json` hold
gold answers from HotpotQA and answers generated from HotpotQA/Wikipedia paragraphs.

- Questions and answers: HotpotQA (Yang et al., 2018), licensed CC BY-SA 4.0,
  https://hotpotqa.github.io, copy `hotpotqa/hotpot_qa` (config `distractor`, split
  `validation`) at commit `1908d6afbbead072334abe2965f91bd2709910ab`.
- Paragraph text inside HotpotQA comes from English Wikipedia (CC BY-SA).
- Generated answers: produced by ibm-granite/granite-4.0-micro (Apache-2.0) from those
  paragraphs; they are derived data and are shared under CC BY-SA 4.0 as well.

If you redistribute these files, keep this notice (ShareAlike, CC BY-SA 4.0).
