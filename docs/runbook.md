# Runbook: measure and operate the VPS deployment

For Hamza, after `docs/deploy.md` is done up to step 11 (data imported, smoke test green).
Results go into `docs/vps-measurements.md`, targets are in `docs/slo.md`, reasons in ADR-054.
Nothing here has run on the VPS yet.

## 1. What each tool does

| Tool | Run it on | Tells you | Effect on visitors |
|---|---|---|---|
| `make measure` (`scripts/measure-prod.mjs`) | your machine | retrieval ms per config; TTFT, prompt and generation tok/s at k_gen 3 and 5 | behaves like one visitor; up to 18 generations |
| `make loadtest` (`loadtest/search-smoke.js`) | your machine | search stays correct and fast at 20 a minute | one visitor's searches |
| `scripts/vps-watch.sh` | VPS | memory per container against the budget, free memory, steal, swap | none |
| `scripts/vps-search-load.sh` | VPS | nothing alone: it is the parallel load for the other two | searches wait a little |
| `scripts/vps-bench.sh` | VPS | tok/s of each thread and pinning layout | **Ask is down** while it runs |
| `scripts/vps-slo.sh` | VPS | the numbers of `docs/slo.md` | none |

On the VPS, use a checkout, so the scripts find each other:

```sh
git clone --depth 1 https://github.com/HamzaRezgui-dev/rag-eval-lab.git ~/rag-eval-lab
cd ~/rag-eval-lab
docker ps --format '{{.Names}}  {{.Label "com.docker.compose.project"}}' | grep web
P=<that project name>
```

Limits you share with the tools: 4 asks a minute and 20 generations per UTC day per IP, 30
searches a minute. Your browser at home counts too. No tool changes or bypasses a limit of the
public site; do not raise one to measure faster.

## 2. The measurement plan

Quiet hours. Two UTC days, because of the 20 generations per day.

### Day 1: baseline (10 minutes or more: it depends on how long an answer takes)

1. On the VPS: `free -m`, and `bash scripts/vps-watch.sh "$P" --seconds 900`. Leave it running.
2. On your machine, at the same time:

   ```sh
   U=https://rag-eval-lab.hamzabuilds.dev
   make measure SMOKE_URL=$U MEASURE_ARGS="--dry-run"
   make measure SMOKE_URL=$U MEASURE_ARGS="--label idle --out idle-day1.json"
   ```

   60 searches, then 17 generations: 1 warm-up, 8 at k_gen 3, 8 at k_gen 5.
3. When it is done: `make loadtest SMOKE_URL=$U` (2 minutes).

### Day 2: under search load, then llama-bench

1. The same questions without and with the load, k_gen 3 only (18 generations in total):

   ```sh
   # your machine
   make measure SMOKE_URL=$U MEASURE_ARGS="--k 3 --n 8 --no-search --label k3-idle --out k3-idle.json"
   # VPS, two terminals: the load, and the watch
   bash scripts/vps-search-load.sh "$P" --seconds 420 --rps 3
   bash scripts/vps-watch.sh "$P" --seconds 420
   # your machine, straight after
   make measure SMOKE_URL=$U MEASURE_ARGS="--k 3 --n 8 --no-search --label k3-load --out k3-load.json"
   ```

2. The bench. In `tmux`, so that a lost connection costs nothing:

   ```sh
   bash scripts/vps-bench.sh "$P" --dry-run
   bash scripts/vps-bench.sh "$P" --pause-llm
   ```

   It pulls the llama.cpp image first (314 MB, 1.24 GB on disk; `docker image rm` it when you
   are done), stops llm, checks memory, runs four cases and starts llm again. How long it takes on the VPS is not measured. Afterwards:
   `make smoke SMOKE_URL=$U SMOKE_ARGS=--no-ask` (today's generations are used up).

More samples: repeat day 1 with `--offset 20` and the same label, then
`node scripts/measure-prod.mjs --merge idle-day1.json idle-day2.json`. From 20 samples per
k_gen it also prints a p95. The ADR-028 verdict needs at least 8 asks at k_gen 3; asks that
timed out count as over the limit. `--out` is written after every request, so Ctrl-C keeps it.

## 3. How to read the results

- **TTFT** (time to first token) is prompt tokens divided by prompt tok/s, plus a little. It
  leaves out queueing and your network. If TTFT is high, compare prompt tok/s with the bench.
- **ADR-028, generator**: change it if TTFT p50 at k_gen 3 is over 15 s, llm peak RSS is over
  2.9 GB, or the host has under 0.5 GB available. `measure` checks the first, `vps-watch` the
  other two (exit 1).
- **ADR-020, pinning**: production is `pinned`, tg and pp at 3 threads. The alternative
  (`-t 3 -tb 4`) is `unpinned`, tg at 3 and pp at 4. Compare the two in the **load** rows,
  and the search latency printed under each load case. The faster one under load wins. A
  difference smaller than the stddev column is no difference. The layouts run one after the
  other, so a change of steal in between looks like a layout effect: repeat the sweep before
  you act on a small difference. pp drives TTFT, tg the speed of the answer; if they disagree,
  TTFT has the target (ADR-028). A row marked `load ended early` does not count.
- **`-t 2`**: if tg at 2 threads is as fast as at 3, memory bandwidth is the limit, not cores.
- **k_gen 5** stays off as the default whatever its TTFT: it did not improve answers (ADR-026).
- **Steal** is CPU time the host gave to other customers. If it is above a few percent, repeat
  the run at another hour before you conclude anything.
- **Swap in/out**: short bursts are fine. Constant traffic means the memory budget is wrong.
- **Memory**: compare "in use" with the plan's estimate. The cgroup peak includes page cache,
  so llm close to 3 GiB there is normal.

What cannot be measured in production, and what replaces it:

| Not possible | Why | Instead |
|---|---|---|
| More than 20 generations a day from one place | daily cap | several days and `--merge`; `vps-slo.sh` over all real asks |
| Answer quality (EM, F1) at k_gen 3 and 5 | needs `/internal/answer`, forbidden in production | done on the dev machine (gen200, ADR-026); same model file and prompt |
| `-tb 4` in the real server | needs another llm command, i.e. a deploy | the bench decides; if unpinned wins, change the compose file, deploy, repeat day 2 step 1 |
| The maximum search rate | would need the limits off, or a load that hurts visitors | not needed for a demo; a local stack if ever |

## 4. When something is wrong

There is no Prometheus here (ADR-054). An uptime monitor sends the alerts; `docs/slo.md` says
how to set it up. Start with `bash scripts/vps-check.sh "$P"`, `free -m` and `docker ps`.

### Alert: site down (`/healthz` fails)

- Means: web, Traefik, DNS or the whole VPS is down.
- Diagnose: does `https://hamzabuilds.dev` work? If not, it is the VPS or Traefik. If it does:
  `docker logs --tail 50 <web container>`.
- Fix: restart web in Coolify. After a bad deploy, roll back (`docs/deploy.md` step 12).

### Alert: stack not ready (`/api/health` without `"ml":"ok"` or `"llm":"ok"`)

`/api/health` answers 200 as long as the database does, so the monitor has to look at the text.

| Shows | Diagnose | Fix |
|---|---|---|
| HTTP 503, `db: down` | `docker logs --tail 50 <db>`, `df -h /` | free disk space if it is full; restart db |
| `ml: degraded` | `docker logs <ml> 2>&1 \| grep -E 'model\|warm'` | no active data release: `docs/deploy.md` step 11; `model_load_failed`: check models-init, then restart ml |
| `ml: down` | `docker inspect -f '{{.State.OOMKilled}} {{.State.ExitCode}}' <ml>` | restart ml; if it was out of memory, run `vps-watch.sh` and compare |
| `llm: down` | is a bench running or was it killed? `docker ps -a \| grep llm`, `docker logs --tail 50 <llm>` | `docker start <llm>`; exit 64 is a key problem (`docs/deploy.md` step 13) |
| `llm: degraded` | three failures in a row opened the breaker; read llm's log | it closes at the next ask that succeeds; if that fails too, restart llm |

Search works without llm. Do not take the site down for an Ask problem.

### Asks are slow

- `bash scripts/vps-slo.sh "$P"`: a high queue time means many visitors, a high TTFT means a
  slow CPU. Then `vmstat 5` for steal and swap.
- Slow retrieval only now and then, after quiet periods, points to the database's page cache
  being evicted (ADR-049). Compare p50 and p99 in `vps-slo.sh`.

### Messages of the tools

| Message | Means | Do |
|---|---|---|
| `measure-prod: not ready: ...` | a dependency is not ok | the table above |
| `stopped early: daily_limit` | this IP used its 20 generations | go on after midnight UTC; the report keeps what it has |
| `stopped early: stored` or `daily_budget_reached` | all 500 generations of the day are used | same; look at who used them: `budget_exhausted` in the api log |
| `asked to wait N s (rate_limited)` | you or someone at your IP is using the site | nothing, it retries once |
| `the live llm is running: add --pause-llm` | the bench never runs beside llm | add the flag in a quiet hour |
| `not enough free memory, refusing to start` | under 3,572 MB available even without llm; llm was started again | `docker stats --no-stream`; do not force it |
| `COULD NOT START llm` | the restart after the bench failed | the `docker start` command it prints, then llm's log |
| `llama-bench failed (exit 137 ...)` | it hit its 3 GiB limit | note it in lessons.md; it means the model does not fit as planned |
| `vps-search-load.sh` shows errors | ml was busy, restarting, or slower than 10 s | lower `--rps`; read ml's log |

A VPS reboot during the bench leaves llm stopped, because Docker does not restart a container
that was stopped by hand: `docker start <llm>`.

## 5. How this was checked

On the dev machine, 2026-12-24, against a throwaway stack with the `ci` corpus and the **fake**
llm: every script here, including the load stopped with a signal and with `kill -9`. The bench
ran with a 1.2 MB toy model: full sweep, too little memory, and TERM and HUP in mid-run, with a
stand-in llm container that was started again each time. Not checked: the real model in the
bench, a real SSH drop, Coolify's reaction to a stopped llm, and any number for the VPS.
