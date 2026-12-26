#!/usr/bin/env bash
# llama-bench sweep on the VPS, run BY HAMZA during a quiet hour (plan.md M5; ADR-020, ADR-054).
#
#   bash scripts/vps-bench.sh <compose project> --dry-run        # what it would do, and the memory check
#   bash scripts/vps-bench.sh <compose project> --pause-llm      # the sweep; Ask is down meanwhile
#
# Options: --reps 3   --load-rps 3   --prompt 366   --gen 32   --out <dir>
#
# Four runs: {pinned to cores 1-3 with -t 2,3; unpinned with -t 3,4} x {idle, search load}.
# llama-bench has no -tb. It times prompt processing (pp) and generation (tg) separately, each
# at -t threads, so llama-server's "-t 3 -tb 4" is tg at 3 threads and pp at 4.
#
# The box cannot hold two copies of the model. So the script refuses to run while the live llm
# is up, unless --pause-llm lets it stop that container first; it is started again at the end,
# also after Ctrl-C, an error or a dropped SSH connection. It then checks that the bench's
# whole memory limit plus the 0.5 GB floor of ADR-028 is free, and refuses otherwise.
# Search, the Eval lab and the site stay up. Ask answers 503 until llm is back.
set -uo pipefail
start_dir=$PWD
cd "$(dirname "${BASH_SOURCE[0]}")" || exit 2
# shellcheck source=scripts/vps-lib.sh
. ./vps-lib.sh

# The image apps/llm/Dockerfile copies llama-server from: same build, same CPU backends. Our
# own llm image has no bench. A test fails if the two digests differ.
IMAGE=ghcr.io/ggml-org/llama.cpp:server-b13119@sha256:e8da32ac2b1806db0afa27c50874d474cd8576437e452da17173991540b4dd41
MODEL=/gguf/ibm-granite/granite-4.0-micro-GGUF/55cded3dcb8ab9f0fdd5373f4e960ffb7fda1c61/granite-4.0-micro-Q4_K_M.gguf
LIMIT_MB=3072 # like the llm service
FLOOR_MB=500  # ADR-028
NEED_MB=$((LIMIT_MB + FLOOR_MB))

project="" pause=0 dry=0 reps=3 rps=3 prompt=366 gen=32 out="" volume=""
while [ $# -gt 0 ]; do
  case "$1" in
    --pause-llm) pause=1 ;;
    --dry-run) dry=1 ;;
    --reps) reps="${2:-}"; shift ;;
    --load-rps) rps="${2:-}"; shift ;;
    --prompt) prompt="${2:-}"; shift ;;
    --gen) gen="${2:-}"; shift ;;
    --out) out="${2:-}"; shift ;;
    --volume) volume="${2:-}"; shift ;; # these two are for trying the script with a tiny model
    --model) MODEL="${2:-}"; shift ;;
    --*) die "unknown option $1" ;;
    *) project="$1" ;;
  esac
  shift
done
[ -n "$project" ] || die "usage: vps-bench.sh <compose project> [--dry-run | --pause-llm] [--reps 3] [--load-rps 3]"
uint_in "$reps" 1 10 || die "--reps must be 1 to 10"
uint_in "$rps" 1 5 || die "--load-rps must be 1 to 5"
uint_in "$prompt" 16 1024 || die "--prompt must be 16 to 1024"
uint_in "$gen" 4 128 || die "--gen must be 4 to 128"

cpus=$(nproc --all)
[ "$cpus" -ge 4 ] || die "this sweep needs 4 CPUs, the host has $cpus"
ml=$(container_of "$project" ml)
if [ -z "$ml" ] || ! is_running "$ml"; then die "no running ml container in project $project (needed for the search load)"; fi
llm=$(container_of "$project" llm)
if [ -z "$volume" ]; then
  [ -n "$llm" ] || die "no llm container in project $project"
  # Coolify prefixes volume names, so take the real one from the container.
  volume=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/gguf"}}{{.Name}}{{end}}{{end}}' "$llm")
  [ -n "$volume" ] || die "the llm container has no /gguf volume"
fi
llm_up=0
if [ -n "$llm" ] && is_running "$llm"; then llm_up=1; fi

check_memory() {
  local free
  free=$(mem_available_mb)
  echo "memory: $free MB available, $NEED_MB MB needed ($LIMIT_MB limit of the bench + $FLOOR_MB floor)"
  [ "$free" -ge "$NEED_MB" ]
}

if [ "$dry" = 1 ]; then
  echo "project $project, model volume $volume, $cpus CPUs, llm running: $llm_up"
  check_memory || echo "not enough now; stopping llm frees its share, and the check runs again after that"
  echo "would run: pinned (cpuset 1-3, -t 2,3) and unpinned (cpuset 0-3, -t 3,4), each idle and with $rps searches/s,"
  echo "           pp $prompt tokens and tg $gen tokens, $reps repetitions, in $IMAGE"
  exit 0
fi
if [ "$llm_up" = 1 ] && [ "$pause" = 0 ]; then
  die "the live llm is running: add --pause-llm (Ask is down during the bench), or --dry-run to look first"
fi
# Before anything is stopped, so a slow pull is not downtime.
docker image inspect "$IMAGE" >/dev/null 2>&1 || docker pull -q "$IMAGE" || die "could not pull the llama.cpp image"

out="${out:-$HOME/rag-eval-lab-bench-$(date -u +%Y%m%dT%H%M%SZ)}"
case "$out" in /*) ;; *) out="$start_dir/$out" ;; esac
mkdir -p "$out" || die "cannot write to $out"
bench="$project-llama-bench"
load_pid="" run_pid="" VMSTAT_PID="" stopped=0

# shellcheck disable=SC2329 # called by the traps below
cleanup() {
  trap '' INT TERM HUP PIPE # finish this even if the terminal is gone
  [ -z "$load_pid" ] || kill "$load_pid" 2>/dev/null
  [ -z "$VMSTAT_PID" ] || kill "$VMSTAT_PID" 2>/dev/null
  # The client first (KILL: it would pass TERM on and wait), or it could still create the bench.
  if [ -n "$run_pid" ]; then
    kill -KILL "$run_pid" 2>/dev/null
    wait "$run_pid" 2>/dev/null
  fi
  docker rm -f "$bench" >/dev/null 2>&1
  if [ "$stopped" = 1 ]; then
    echo "starting llm again"
    # Interrupted during `docker stop`, only the client died: the daemon still stops llm, and a
    # start before that is done does nothing. This stop waits for the pending one.
    docker stop "$llm" >/dev/null 2>&1
    if docker start "$llm" >/dev/null; then
      for _ in $(seq 60); do
        [ "$(docker inspect -f '{{.State.Health.Status}}' "$llm" 2>/dev/null)" = healthy ] && break
        sleep 5
      done
      echo "llm is $(docker inspect -f '{{.State.Status}}, {{.State.Health.Status}}' "$llm")"
    else
      echo "COULD NOT START llm: run  docker start $llm"
    fi
  fi
}
trap cleanup EXIT
trap 'exit 130' INT TERM HUP

if [ "$llm_up" = 1 ]; then
  echo "stopping llm; Ask is down from now on"
  stopped=1
  docker stop "$llm" >/dev/null || die "could not stop llm"
fi

rows=""
run_case() { # <layout> <cpuset> <threads> <idle|load>
  local name="$1-$4" host="$4" rc n st stm si so idle avail low
  echo "== $name: cpuset $2, -t $3 ($(date -u +%T) UTC)"
  check_memory || die "not enough free memory, refusing to start (docs/runbook.md)"
  if [ "$4" = load ]; then
    bash ./vps-search-load.sh "$project" --seconds 1800 --rps "$rps" >"$out/$name.load.txt" 2>&1 &
    load_pid=$!
    sleep 3
    kill -0 "$load_pid" 2>/dev/null || die "the search load did not start: $(cat "$out/$name.load.txt")"
  fi
  start_vmstat 2 "$out/$name.vmstat.txt"
  # In the background: bash runs traps only between commands, and `wait` can be interrupted.
  docker run --rm --name "$bench" --network none --read-only --tmpfs /tmp --user 65534:65534 \
    --cap-drop ALL --security-opt no-new-privileges --cpuset-cpus "$2" \
    --memory "${LIMIT_MB}m" --memory-swap "${LIMIT_MB}m" --oom-score-adj 500 \
    -v "$volume:/gguf:ro" --entrypoint /app/llama "$IMAGE" bench \
    -m "$MODEL" -t "$3" -p "$prompt" -n "$gen" -r "$reps" -b 512 -ub 256 -lm none -fa auto \
    -o jsonl >"$out/$name.jsonl" 2>"$out/$name.err.txt" &
  run_pid=$!
  low=$(mem_available_mb)
  while kill -0 "$run_pid" 2>/dev/null; do
    avail=$(mem_available_mb)
    [ "$avail" -lt "$low" ] && low=$avail
    sleep 1
  done
  wait "$run_pid"
  rc=$?
  run_pid=""
  kill "$VMSTAT_PID" 2>/dev/null
  wait "$VMSTAT_PID" 2>/dev/null
  VMSTAT_PID=""
  if [ "$4" = load ]; then
    if ! kill -0 "$load_pid" 2>/dev/null; then
      host="load ended early"
      echo "   WARNING: the search load ended before the bench did; do not use this case"
    fi
    kill -TERM "$load_pid" 2>/dev/null
    wait "$load_pid" 2>/dev/null
    load_pid=""
    sed 's/^/   /' "$out/$name.load.txt"
  fi
  [ "$rc" = 0 ] || die "llama-bench failed (exit $rc; 137 = out of memory): $(tail -n 3 "$out/$name.err.txt")"

  read -r n st stm si so idle < <(summarize_vmstat "$out/$name.vmstat.txt")
  echo "   vmstat: $n samples, steal $st % avg, $stm % max, swap in $si and out $so KiB/s max, idle $idle %; lowest available memory $low MB"
  # One JSON object per line: pp has n_gen 0, tg has n_prompt 0.
  while IFS= read -r l; do
    local threads np ng ts sd test
    threads=$(field n_threads "$l") np=$(field n_prompt "$l") ng=$(field n_gen "$l")
    ts=$(field avg_ts "$l") sd=$(field stddev_ts "$l")
    if [ "$ng" = 0 ]; then test="pp$np"; else test="tg$ng"; fi
    rows+="| $1 | $host | $threads | $test | $(printf '%.2f' "$ts") | $(printf '%.2f' "$sd") | $st / $stm | $si / $so | $low |"$'\n'
  done <"$out/$name.jsonl"
}
field() { sed -n "s/.*\"$1\": *\"\{0,1\}\([^,\"}]*\).*/\1/p" <<<"$2"; }

run_case pinned 1-3 2,3 idle
run_case unpinned 0-3 3,4 idle
run_case pinned 1-3 2,3 load
run_case unpinned 0-3 3,4 load

{
  echo "llama-bench, $(date -u +%F), $(sed -n 's/^model name[^:]*: //p' /proc/cpuinfo | head -n1), $cpus CPUs"
  echo "image $IMAGE"
  echo "model $(basename "$MODEL"), -b 512 -ub 256 -lm none -fa auto, $reps repetitions, load $rps searches/s"
  echo
  echo "| layout | host | threads | test | tok/s | stddev | steal % avg / max | swap in / out max KiB/s | lowest available MB |"
  echo "|---|---|---|---|---|---|---|---|---|"
  printf '%s' "$rows"
} | tee "$out/summary.md"
echo
echo "raw files: $out"
