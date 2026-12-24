# VPS measurements

**Status: NOT MEASURED YET.** The project is not deployed. Every empty cell below means "not
measured yet". Only numbers from the VPS go here, with their date; `docs/runbook.md` section 2
says how to get them. The tools print these tables ready to paste. Dev machine results are in
`docs/STATUS.md` and `eval/reports/`; do not copy them here.

## Conditions

| | |
|---|---|
| Date and hour (UTC) | not measured yet |
| Pin commit deployed | |
| Corpus | |
| CPU model (`lscpu`) | |
| `free -m` before the run: total, used, available, swap used | |

## Retrieval per config (`make measure`, idle)

| config | n | failed | ml ms, p50 (min to max) | ml ms, p95 | client ms, p50 |
|---|---|---|---|---|---|
| fts | not measured yet | | | | |
| dense | not measured yet | | | | |
| hybrid | not measured yet | | | | |

## Ask (`make measure`)

| run | k_gen | generations | TTFT ms, p50 (min to max) | TTFT ms, p95 | prompt tokens, p50 | prompt tok/s, p50 | gen tokens, p50 | gen tok/s, p50 | outcomes |
|---|---|---|---|---|---|---|---|---|---|
| day 1, idle | 3 | not measured yet | | | | | | | |
| day 1, idle | 5 | not measured yet | | | | | | | |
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
| Generator (ADR-028) | keep it if TTFT p50 at k_gen 3 is at most 15 s, llm peak RSS at most 2.9 GB, and at least 0.5 GB stays available | open |
| Pinning (ADR-020) | the faster of pinned `-tb 3` and unpinned `-tb 4` under search load | open |
| SLO targets (`docs/slo.md`) | confirm or change them after the first 28 days | open |
