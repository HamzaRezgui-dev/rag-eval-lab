#!/usr/bin/env bash
# Bounded search load from inside the ml container, run BY HAMZA ON THE VPS during a quiet
# hour, while an ask or llama-bench is being measured (plan.md M5, ADR-054).
#
#   bash scripts/vps-search-load.sh <compose project> [--seconds 300] [--rps 3]
#
# Why not through the public URL: one visitor is limited to 30 searches a minute, too few to
# show contention, and the limits must stay as they are. This talks to ml directly, on
# 127.0.0.1 inside its own container, so no limit changes and nothing is exposed.
#
# One request at a time, dense, fts and hybrid in turn, fixed generic questions, no question
# ids. At most 5 requests a second and 30 minutes. Visitors' searches wait behind these (ml
# runs one search at a time). Ctrl-C stops it: the loop ends when its input closes.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")" || exit 2
# shellcheck source=scripts/vps-lib.sh
. ./vps-lib.sh

project="" seconds=300 rps=3
while [ $# -gt 0 ]; do
  case "$1" in
    --seconds) seconds="${2:-}"; shift ;;
    --rps) rps="${2:-}"; shift ;;
    --*) die "unknown option $1" ;;
    *) project="$1" ;;
  esac
  shift
done
[ -n "$project" ] || die "usage: vps-search-load.sh <compose project> [--seconds 300] [--rps 3]"
uint_in "$seconds" 1 1800 || die "--seconds must be 1 to 1800"
uint_in "$rps" 1 5 || die "--rps must be 1 to 5"

ml=$(container_of "$project" ml)
if [ -z "$ml" ] || ! is_running "$ml"; then die "no running ml container in project $project"; fi

# The container only has Python's standard library to spare, which is enough. stdin stays open
# as the off switch: killing `docker exec` alone would leave the loop running in the container.
read -r -d '' loop <<'PY' || true
import json, os, sys, threading, time, urllib.error, urllib.request
seconds, rps = float(sys.argv[1]), float(sys.argv[2])
stop = threading.Event()
def watch():
    while os.read(0, 1024):
        pass
    stop.set()
threading.Thread(target=watch, daemon=True).start()
questions = [
    "Which film was released first?", "What is the capital of the country?",
    "Which university did the politician attend?", "In what year was the club founded?",
    "Which company owns the television network?", "Who directed the movie?",
    "Are both writers from the same country?", "What genus includes the species?",
]
configs = ["dense", "fts", "hybrid"]
ms = {c: [] for c in configs}
errors = {c: 0 for c in configs}
start = time.monotonic()
i = 0
while time.monotonic() - start < seconds and not stop.is_set():
    c = configs[i % 3]
    body = json.dumps({"query": questions[i % 8], "config": c, "k": 10}).encode()
    req = urllib.request.Request("http://127.0.0.1:8000/retrieve", body, {"content-type": "application/json"})
    t = time.monotonic()
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            r.read()
        ms[c].append((time.monotonic() - t) * 1000)
    except (urllib.error.URLError, OSError):
        errors[c] += 1
    i += 1
    stop.wait(max(0.0, start + i / rps - time.monotonic()))
took = time.monotonic() - start
print(f"load: {i} searches in {took:.0f} s ({i / took:.2f} per second, asked for {rps:g})")
for c in configs:
    s = sorted(ms[c])
    at = lambda p: f"{s[max(0, -(-len(s) * p // 100) - 1)]:.0f}" if s else "-"
    print(f"load: {c} n {len(s)} errors {errors[c]} p50 {at(50)} ms p95 {at(95)} ms max {at(100)} ms")
PY

# setsid: Ctrl-C must reach this script only, which then closes the loop's input and still
# gets its summary. If the script is killed outright, the input closes too.
# shellcheck disable=SC2034 # used in the trap
exec {input}> >(exec setsid docker exec -i "$ml" python -c "$loop" "$seconds" "$rps")
pid=$!
trap 'exec {input}>&-' INT TERM HUP
wait "$pid"
rc=$?
if [ "$rc" -gt 128 ]; then # the trap interrupted wait: wait for the summary
  wait "$pid"
  rc=$?
fi
exit "$rc"
