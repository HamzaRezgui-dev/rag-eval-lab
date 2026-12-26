#!/usr/bin/env bash
# The numbers behind docs/slo.md, from data the stack already keeps. Run BY HAMZA ON THE VPS.
# Read-only: one SELECT on public.request_timing (one row per ask, 30 days, no text, no IP)
# and the api container's own request log.
#
#   bash scripts/vps-slo.sh <compose project> [--days 28]
#
# The search part only covers the api container's current log: a deploy starts a new one, and
# Docker keeps 3 files of 10 MB. The first log date is printed; note the result before a deploy.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")" || exit 2
# shellcheck source=scripts/vps-lib.sh
. ./vps-lib.sh

project="" days=28
while [ $# -gt 0 ]; do
  case "$1" in
    --days) days="${2:-}"; shift ;;
    --*) die "unknown option $1" ;;
    *) project="$1" ;;
  esac
  shift
done
[ -n "$project" ] || die "usage: vps-slo.sh <compose project> [--days 28]"
uint_in "$days" 1 30 || die "--days must be 1 to 30 (rows are deleted after 30)"
db=$(container_of "$project" db)
api=$(container_of "$project" api)
if [ -z "$db" ] || ! is_running "$db"; then die "no running db container in project $project"; fi
[ -n "$api" ] || die "no api container in project $project"

echo "== search (docker logs of the api container)"
docker logs --since "$((days * 24))h" "$api" 2>/dev/null |
  awk '
    /"path":"\/api\/search"/ && /"msg":"request"/ {
      status = $0; sub(/.*"statusCode":/, "", status); sub(/[^0-9].*/, "", status)
      ms = $0; sub(/.*"responseTime":/, "", ms); sub(/[^0-9.].*/, "", ms)
      t = $0; sub(/.*"time":/, "", t); sub(/[^0-9].*/, "", t)
      print status, ms, t
    }' | sort -k2,2n | awk '
    { if (!first || $3 < first) first = $3 }
    $1 >= 500 { bad++ }
    $1 >= 400 && $1 < 500 { refused++; next }
    { v[++n] = $2; if ($1 < 500 && $2 <= 1000) fast++ }
    END {
      if (!n) { print "no searches in the log"; exit }
      printf "since (epoch ms) %s: %d searches, plus %d refused with 4xx (not counted)\n", first, n, refused
      printf "good (no 5xx, within 1000 ms): %d of %d = %.2f %%; 5xx: %d\n", fast, n, 100 * fast / n, bad
      i = int(n * 0.5 + 0.999); j = int(n * 0.95 + 0.999); k = int(n * 0.99 + 0.999)
      printf "duration ms: p50 %.0f, p95 %.0f, p99 %.0f, max %.0f\n", v[i], v[j], v[k], v[n]
    }'

echo "== ask (public.request_timing, last $days days)"
# Not counted: the visitor left, or the daily budget said no (a limit working as designed).
docker exec -i "$db" psql -X -q -U postgres -d rag -P footer=off -v ON_ERROR_STOP=1 -v days="$days" <<'SQL'
\echo asks by status
SELECT status, count(*) FROM public.request_timing
WHERE created_at > now() - make_interval(days => :days) GROUP BY 1 ORDER BY 2 DESC;
\echo good = answered, stored, low_relevance or no_passages
SELECT count(*) FILTER (WHERE status IN ('answered', 'stored', 'low_relevance', 'no_passages')) AS good,
       count(*) AS counted,
       round(100.0 * count(*) FILTER (WHERE status IN ('answered', 'stored', 'low_relevance', 'no_passages'))
             / nullif(count(*), 0), 1) AS good_pct
FROM public.request_timing
WHERE created_at > now() - make_interval(days => :days)
  AND status NOT IN ('aborted', 'daily_limit', 'daily_budget_reached');
\echo generations by k_gen (percentiles leave timeouts out: more timeouts = slower than shown)
SELECT k, count(*) FILTER (WHERE status = 'answered') AS n,
       count(*) FILTER (WHERE status = 'timeout') AS timeouts,
       round(percentile_cont(0.5) WITHIN GROUP (ORDER BY (timings->>'ttftMs')::numeric) FILTER (WHERE status = 'answered')) AS ttft_p50_ms,
       round(percentile_cont(0.95) WITHIN GROUP (ORDER BY (timings->>'ttftMs')::numeric) FILTER (WHERE status = 'answered')) AS ttft_p95_ms,
       round(percentile_cont(0.5) WITHIN GROUP (ORDER BY (timings->>'queueMs')::numeric) FILTER (WHERE status = 'answered')) AS queue_p50_ms,
       round(percentile_cont(0.5) WITHIN GROUP (ORDER BY (timings->>'genTokS')::numeric) FILTER (WHERE status = 'answered')::numeric, 1) AS gen_tok_s_p50
FROM public.request_timing
WHERE created_at > now() - make_interval(days => :days) AND status IN ('answered', 'timeout')
GROUP BY k ORDER BY k;
\echo retrieval inside asks
SELECT config, count(*) AS n,
       round(percentile_cont(0.5) WITHIN GROUP (ORDER BY (timings->>'retrievalMs')::numeric)) AS p50_ms,
       round(percentile_cont(0.99) WITHIN GROUP (ORDER BY (timings->>'retrievalMs')::numeric)) AS p99_ms
FROM public.request_timing
WHERE created_at > now() - make_interval(days => :days) AND timings ? 'retrievalMs'
GROUP BY config ORDER BY config;
SQL
