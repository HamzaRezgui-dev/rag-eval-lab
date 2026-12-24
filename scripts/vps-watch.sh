#!/usr/bin/env bash
# Memory per container against the budget of plan.md section 10, and host steal and swap, while
# something else runs (an ask measurement, the search load). Run BY HAMZA ON THE VPS. Changes
# nothing: `docker inspect`, `docker exec` to read each container's own cgroup files, vmstat.
#
#   bash scripts/vps-watch.sh <compose project> [--seconds 300] [--interval 10]
#
# Start it, then start the measurement. Exit 1 if a rule of ADR-028 or ADR-020 is broken: llm
# peak RSS over 2.9 GB, less than 0.5 GB available on the host, an OOM kill, or a restart.
#
# "in use" is anon + shared memory: what cannot be dropped. Docker's own number also counts
# page cache, e.g. llm sits at its 3 GiB limit after reading the 2.1 GB model file.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")" || exit 2
# shellcheck source=scripts/vps-lib.sh
. ./vps-lib.sh

project="" seconds=300 interval=10
while [ $# -gt 0 ]; do
  case "$1" in
    --seconds) seconds="${2:-}"; shift ;;
    --interval) interval="${2:-}"; shift ;;
    --*) die "unknown option $1" ;;
    *) project="$1" ;;
  esac
  shift
done
[ -n "$project" ] || die "usage: vps-watch.sh <compose project> [--seconds 300] [--interval 10]"
uint_in "$interval" 2 60 || die "--interval must be 2 to 60"
uint_in "$seconds" $((interval * 2)) 3600 || die "--seconds must be at least two intervals, at most 3600"

SERVICES="llm ml db api web"
# plan.md section 10: limit in MiB and the estimated steady use, printed next to the result.
declare -A LIMIT=([llm]=3072 [ml]=512 [db]=768 [api]=256 [web]=256)
declare -A PLAN=([llm]="2.45 to 2.75 GB" [ml]="0.2 to 0.35 GB" [db]="0.35 to 0.6 GB"
  [api]="0.1 to 0.18 GB" [web]="0.1 to 0.18 GB")

declare -A ID=() STARTED=() MAXUSE=() PEAK=() OOM=()
for s in $SERVICES; do
  id=$(container_of "$project" "$s")
  if [ -n "$id" ] && is_running "$id"; then
    ID[$s]=$id
    STARTED[$s]=$(docker inspect -f '{{.State.StartedAt}}' "$id")
    MAXUSE[$s]=0
  else
    echo "note: no running $s container in project $project"
  fi
done
[ "${#ID[@]}" -gt 0 ] || die "no running container in project $project"

# "<in use bytes> <cgroup peak bytes since start> <oom kills>"
# shellcheck disable=SC2016 # expanded by the container's shell
read_cgroup() {
  docker exec "$1" sh -c '
    cd /sys/fs/cgroup || exit 1
    use=0
    while read -r k v; do case "$k" in anon | shmem) use=$((use + v)) ;; esac; done <memory.stat
    while read -r k v; do [ "$k" = oom_kill ] && oom=$v; done <memory.events
    read -r peak <memory.peak || peak=0
    echo "$use $peak ${oom:-0}"' 2>/dev/null
}

tmp=$(mktemp)
start_vmstat "$interval" "$tmp"
trap 'kill "$VMSTAT_PID" 2>/dev/null; rm -f "$tmp"' EXIT

echo "watching $project for $seconds s, every $interval s, from $(date -u +%FT%TZ)"
first_avail=$(mem_available_mb)
min_avail=$first_avail
samples=0
end=$((SECONDS + seconds))
while [ "$SECONDS" -lt "$end" ]; do
  line=""
  for s in "${!ID[@]}"; do
    read -r use peak oom < <(read_cgroup "${ID[$s]}") || continue
    is_uint "${use:-}" || continue
    [ "$use" -gt "${MAXUSE[$s]}" ] && MAXUSE[$s]=$use
    PEAK[$s]=$peak
    OOM[$s]=$oom
    line="$line $s $((use / 1048576))"
  done
  avail=$(mem_available_mb)
  [ "$avail" -lt "$min_avail" ] && min_avail=$avail
  samples=$((samples + 1))
  echo "$(date -u +%T) available $avail MB; in use, MiB:$line"
  sleep "$interval"
done

fail=0
gb() { awk -v b="$1" 'BEGIN {printf "%.3f", b / 1e9}'; }
echo
echo "| container | in use, max of $samples samples (GB) | cgroup peak incl. page cache (GB) | limit (MiB) | plan estimate | OOM kills |"
echo "|---|---|---|---|---|---|"
sum=0
for s in $SERVICES; do
  [ -n "${ID[$s]:-}" ] || continue
  sum=$((sum + MAXUSE[$s]))
  if [ "${MAXUSE[$s]}" -eq 0 ]; then
    echo "| $s | could not be read | - | ${LIMIT[$s]} | ${PLAN[$s]} | - |"
    fail=1
    continue
  fi
  echo "| $s | $(gb "${MAXUSE[$s]}") | $(gb "${PEAK[$s]}") | ${LIMIT[$s]} | ${PLAN[$s]} | ${OOM[$s]} |"
done
echo "| sum | $(gb "$sum") | | | 3.2 to 4.05 GB | |"
echo

verdict() { # <0 = pass> <text>
  if [ "$1" = 0 ]; then echo "ok   $2"; else
    echo "FAIL $2"
    fail=1
  fi
}

if [ -n "${ID[llm]:-}" ]; then
  # Peak RSS since llama-server started (it is pid 1 in its container).
  hwm=$(docker exec "${ID[llm]}" sed -n 's/^VmHWM:[[:space:]]*\([0-9]*\) kB$/\1/p' /proc/1/status 2>/dev/null)
  if is_uint "${hwm:-}"; then
    verdict "$((hwm * 1024 > 2900000000))" "llm peak RSS $(gb $((hwm * 1024))) GB, rule 2.9 GB or less (ADR-028)"
  else
    verdict 1 "llm peak RSS could not be read"
  fi
fi
for s in $SERVICES; do
  [ -n "${ID[$s]:-}" ] || verdict 1 "$s is not running, so it was not measured"
done
verdict "$((min_avail < 500))" "host available memory: $min_avail MB at the lowest, $first_avail at the start, rule 500 or more (ADR-028)"
for s in "${!ID[@]}"; do
  [ "${OOM[$s]:-0}" = 0 ] || verdict 1 "$s: ${OOM[$s]} OOM kills since it started"
  [ "$(docker inspect -f '{{.State.StartedAt}}' "${ID[$s]}" 2>/dev/null)" = "${STARTED[$s]}" ] ||
    verdict 1 "$s restarted during the watch"
done

kill "$VMSTAT_PID" 2>/dev/null
wait "$VMSTAT_PID" 2>/dev/null
read -r n st stm si so idle < <(summarize_vmstat "$tmp")
echo "info vmstat, $n samples of $interval s: steal $st % on average, $stm % at most; swap in $si and out $so KiB/s at most; idle $idle %"
exit "$fail"
