# shellcheck shell=bash
# Shared by vps-watch.sh, vps-bench.sh, vps-search-load.sh and vps-slo.sh. Sourced, not run.
# Needs bash, docker, awk, sed and vmstat (procps): all on a stock Debian with Docker.

die() {
  echo "$(basename "$0"): $*" >&2
  exit 2
}

# container_of <project> <service>: id of the running or stopped container, empty if none.
container_of() {
  docker ps -aq --filter "label=com.docker.compose.project=$1" \
    --filter "label=com.docker.compose.service=$2" | head -n1
}

is_running() { [ "$(docker inspect -f '{{.State.Running}}' "$1" 2>/dev/null)" = true ]; }

# Memory the kernel can still give out without swapping, in MB. MEMINFO is for the tests.
mem_available_mb() { awk '/^MemAvailable:/ {print int($2 / 1024)}' "${MEMINFO:-/proc/meminfo}"; }

is_uint() { [[ "$1" =~ ^[0-9]+$ ]]; }
uint_in() { is_uint "$1" && [ "$1" -ge "$2" ] && [ "$1" -le "$3" ]; } # <value> <min> <max>

# Host samples: one line per interval until the process is killed. vmstat's first line is the
# average since boot, not a sample, so summarize_vmstat drops it.
start_vmstat() { # <interval seconds> <file>
  LC_ALL=C vmstat -n "$1" >"$2" &
  # shellcheck disable=SC2034 # read by the scripts that source this file
  VMSTAT_PID=$!
}

# "samples steal_avg steal_max swapin_max swapout_max idle_avg" (percent, KiB/s). Columns are
# found by name: newer procps versions add some.
summarize_vmstat() {
  awk '
    $1 == "r" { for (i = 1; i <= NF; i++) c[$i] = i; next }
    $1 ~ /^[0-9]+$/ && ("st" in c) {
      if (!skipped) { skipped = 1; next }
      n++; st += $c["st"]; id += $c["id"]
      if ($c["st"] > stm) stm = $c["st"]
      if ($c["si"] > sim) sim = $c["si"]
      if ($c["so"] > som) som = $c["so"]
    }
    END {
      if (n) printf "%d %.1f %d %d %d %.0f\n", n, st / n, stm, sim, som, id / n
      else print "0 - - - - -"
    }' "$1"
}
