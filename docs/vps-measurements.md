# VPS measurements

**Status: latency of search and Ask measured on 2026-12-27** (idle, one visitor). Hamza decided the same
day that the rest (memory, llama-bench, search load) is not needed for a portfolio demo. An empty cell means
"not measured". Only numbers from the VPS go here, with their date; `docs/runbook.md` section 2
says how to get them. The tools print these tables ready to paste. Dev machine results are in
`docs/STATUS.md` and `eval/reports/`; do not copy them here.

## Conditions

| | |
|---|---|
| Date and hour (UTC) | 2026-12-27, about 22:02 to 22:11 |
| Pin commit deployed | `932508c` (images `2f5159a`) |
| Corpus | dev2000, release `data-r2` |
| CPU model (`lscpu`) | |
| `free -m` before the run: total, used, available, swap used | |

## Retrieval per config (`make measure`, idle)

| config | n | failed | ml ms, p50 (min to max) | ml ms, p95 | client ms, p50 |
|---|---|---|---|---|---|
| fts | 20 | 0 | 222.4 (58.1 to 924.5) | 757.1 | 283 |
| dense | 20 | 0 | 50.9 (20.3 to 90.3) | 71.3 | 102.5 |
| hybrid | 20 | 0 | 247.3 (100 to 1013.3) | 861 | 310 |

## Ask (`make measure`)

| run | k_gen | generations | TTFT ms, p50 (min to max) | TTFT ms, p95 | prompt tokens, p50 | prompt tok/s, p50 | gen tokens, p50 | gen tok/s, p50 | outcomes |
|---|---|---|---|---|---|---|---|---|---|
| day 1, idle | 3 | 8 | 8106.5 (4808 to 11438) | under 20 samples | 326.5 | 40.9 | 18 | 15.2 | 8 answered |
| day 1, idle | 5 | 8 | 14339.5 (8739 to 18228) | under 20 samples | 579 | 40.4 | 18.5 | 13.4 | 8 answered |
| day 2, idle | 3 | not measured yet | | | | | | | |
| day 2, search load 3 a second | 3 | not measured yet | | | | | | | |

## Memory per container (`vps-watch.sh`, during the day 1 asks)

| container | in use, max (GB) | cgroup peak incl. page cache (GB) | limit (MiB) | plan estimate | OOM kills |
|---|---|---|---|---|---|
| llm | not measured yet | | 3072 | 2.45 to 2.75 GB | |
| ml | not measured yet | | 512 | 0.2 to 0.35 GB | |
| db | not measured yet | | 768 | 0.35 to 0.6 GB | |
| api | not measured yet | | 256 | 0.1 to 0.18 GB | |
| web | not measured yet | | 256 | 0.1 to 0.18 GB | |

| llm peak RSS (GB) | lowest available host memory (MB) | steal, average and max (%) | swap in and out, max (KiB/s) |
|---|---|---|---|
| not measured yet | | | |

## llama-bench (`vps-bench.sh`)

| layout | host | threads | test | tok/s | stddev | steal % avg / max | swap in / out max KiB/s | lowest available MB |
|---|---|---|---|---|---|---|---|---|
| not measured yet | | | | | | | | |

Search latency during the two load cases: not measured yet.

## k6 smoke (`make loadtest`)

| date | rate and duration | searches | p95 ms | failed | thresholds |
|---|---|---|---|---|---|
| not measured yet | 20 a minute, 2 min | | | | |

## Decisions that wait for these numbers

| Decision | Rule | Result |
|---|---|---|
| Generator (ADR-028) | keep it if TTFT p50 at k_gen 3 is at most 15 s, llm peak RSS at most 2.9 GB, and at least 0.5 GB stays available | TTFT passes (8.1 s, 8 asks); memory not measured |
| Pinning (ADR-020) | the faster of pinned `-tb 3` and unpinned `-tb 4` under search load | open |
| SLO targets (`docs/slo.md`) | confirm or change them after the first 28 days | open |
