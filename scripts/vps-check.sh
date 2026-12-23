#!/usr/bin/env bash
# Read-only post-deploy check, run BY HAMZA ON THE VPS (agents never connect to it).
# It calls `docker ps/inspect/network inspect/info`, `swapon`, `free`, reads /proc, and
# uses `docker exec` for one thing: opening (and closing) a TCP connection to 1.1.1.1:443
# from db, ml, api, llm and web, without sending any data, to see whether they have egress.
# Nothing is changed. Environment values are never printed. docs/deploy.md step 9.
#
#   bash vps-check.sh <compose project>
#
# The compose project of a Coolify resource is normally its UUID. To find it:
#   docker ps --format '{{.Names}}  {{.Label "com.docker.compose.project"}}' | grep web
#
# Checks what Coolify could change while rewriting docker-compose.prod.yml (threat model
# EXP-1, EXP-4, EXP-5, CFG-4, DOS-16; ADR-020, ADR-050): router labels only on web, no
# published ports, limits, cpusets, oom_score_adj, users, read-only rootfs, secrets in the
# wrong container, networks and egress, health, and the host's swap settings.
#
# `warn` is a known, accepted deviation (ADR-053: Coolify's extra network gives the backend
# egress). It does not fail the script, and it is never printed as `ok`.
set -uo pipefail

project="${1:-}"
if [ -z "$project" ]; then
  echo "usage: bash vps-check.sh <compose project (Coolify resource UUID)>" >&2
  exit 2
fi

fail=0
ok() { echo "ok   $*"; }
bad() {
  echo "FAIL $*"
  fail=1
}
warnings=0
warn() {
  echo "warn $*"
  warnings=$((warnings + 1))
}
note() { echo "info $*"; }

# Secrets (DB-5, audit M-1). Coolify's env_file holds all six; each service may have the
# real value only under the names in OWN, and must have the placeholder for the others.
SECRETS="POSTGRES_PASSWORD RAG_OWNER_PASSWORD OPS_PASSWORD API_RO_PASSWORD ML_RO_PASSWORD LLM_API_KEY"
declare -A OWN=([db]="POSTGRES_PASSWORD RAG_OWNER_PASSWORD OPS_PASSWORD API_RO_PASSWORD ML_RO_PASSWORD"
  [migrate]=PGPASSWORD [ml]=PGPASSWORD [api]="PGPASSWORD LLM_API_KEY" [llm]=LLAMA_API_KEY
  [ops]=PGPASSWORD [web]="" [models-init]="" [llm-init]="" [bundle-fetch]="")

# "<name> placeholder|empty|set" for every variable of a container. The comparison happens
# inside docker's template, so no value ever reaches this script or its output.
# shellcheck disable=SC2016 # Go template, not shell variables
env_state() {
  local fmt='{{range .Config.Env}}{{$n := index (split . "=") 0}}{{$n}} '
  fmt+='{{if eq . (printf "%s=not-for-this-service" $n)}}placeholder'
  fmt+='{{else if eq . (printf "%s=" $n)}}empty{{else}}set{{end}}{{"\n"}}{{end}}'
  docker inspect -f "$fmt" "$1"
}

# open | closed | unknown. bash's /dev/tcp and coreutils' timeout are in all five images.
egress() {
  local r rc
  r=$(docker exec "$1" timeout 4 bash -c \
    'if (exec 3<>/dev/tcp/1.1.1.1/443) 2>/dev/null; then echo open; else echo closed; fi' 2>/dev/null)
  rc=$?
  case "$rc:$r" in
    0:open | 0:closed) echo "$r" ;;
    124:*) echo closed ;; # timed out: packets dropped
    *) echo unknown ;;
  esac
}

# Expected values (docker-compose.prod.yml). Memory in bytes.
declare -A MEM=([db]=805306368 [migrate]=67108864 [models-init]=268435456 [ml]=536870912
  [api]=268435456 [web]=268435456 [llm]=3221225472 [llm-init]=268435456 [ops]=402653184
  [bundle-fetch]=268435456)
declare -A SWAP=([db]=805306368 [ml]=536870912 [llm]=3221225472)
declare -A OOM=([db]=-500 [llm]=0)
declare -A CPUSET=([ml]=0 [llm]=1-3)
declare -A USR=([db]=postgres [migrate]=65534:65534 [models-init]=10001:10001
  [ml]=10001:10001 [api]=1000:1000 [web]=1000:1000 [llm]=65534:65534
  [llm-init]=10001:10001 [ops]=10001:10001 [bundle-fetch]=10001:10001)
LONG_RUNNING="db ml api web llm"
READ_ONLY="migrate models-init ml api web llm llm-init ops bundle-fetch"
# Run by hand (profile tools), so their exit state is reported but never a failure here.
ON_DEMAND="ops bundle-fetch"

ids=$(docker ps -a -q --filter "label=com.docker.compose.project=$project")
if [ -z "$ids" ]; then
  echo "no containers with label com.docker.compose.project=$project" >&2
  exit 2
fi

seen=""
declare -A EGRESS=()
for id in $ids; do
  svc=$(docker inspect -f '{{index .Config.Labels "com.docker.compose.service"}}' "$id")
  seen="$seen $svc"
  fmt='{{.State.Status}} {{.State.ExitCode}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}} '
  fmt+='{{if .Config.User}}{{.Config.User}}{{else}}(image){{end}} {{.HostConfig.ReadonlyRootfs}} '
  fmt+='{{.HostConfig.Memory}} {{.HostConfig.MemorySwap}} '
  fmt+='{{if .HostConfig.CpusetCpus}}{{.HostConfig.CpusetCpus}}{{else}}none{{end}} {{.HostConfig.OomScoreAdj}}'
  read -r state code health user ro mem swap cpuset oom < <(docker inspect -f "$fmt" "$id")
  ports=$(docker inspect -f '{{range $p, $b := .HostConfig.PortBindings}}{{if $b}}{{$p}} {{end}}{{end}}' "$id")
  traefik=$(docker inspect -f '{{range $k, $v := .Config.Labels}}{{$k}}={{$v}}{{"\n"}}{{end}}' "$id" |
    grep '^traefik\.' || true)
  nets=$(docker inspect -f '{{range $n, $_ := .NetworkSettings.Networks}}{{$n}} {{end}}' "$id")

  echo "== $svc: $state (exit $code), health $health, user $user, read-only $ro, mem $mem," \
    "memswap $swap, cpuset $cpuset, oom_score_adj $oom, networks [ ${nets}]"

  # Exposure (EXP-1, EXP-4).
  if [ -n "$ports" ]; then bad "$svc: published ports: $ports"; else ok "$svc: no published ports"; fi
  if [ "$svc" = web ]; then
    if grep -q '^traefik\.http\.routers\..*\.rule=' <<<"$traefik"; then
      ok "web: Traefik router present"
      grep -E '\.rule=|loadbalancer\.server\.port=|middlewares=' <<<"$traefik" | sed 's/^/       /'
    else
      bad "web: no Traefik router rule (domain not set on web?)"
    fi
  else
    if grep -q '^traefik\.http\.' <<<"$traefik"; then
      bad "$svc: Traefik router labels present (an auto-domain left on?):"
      grep '^traefik\.http\.' <<<"$traefik" | sed 's/^/       /'
    fi
    if grep -qx 'traefik.enable=false' <<<"$traefik"; then
      ok "$svc: traefik.enable=false"
    else
      bad "$svc: traefik.enable=false is missing (Coolify changed the labels?)"
    fi
  fi

  # Limits and isolation as committed.
  [ "${MEM[$svc]:-}" = "" ] || [ "$mem" = "${MEM[$svc]}" ] || bad "$svc: memory $mem, expected ${MEM[$svc]}"
  [ "${SWAP[$svc]:-}" = "" ] || [ "$swap" = "${SWAP[$svc]}" ] ||
    bad "$svc: memswap $swap, expected ${SWAP[$svc]} (no swap for this service)"
  [ "${OOM[$svc]:-}" = "" ] || [ "$oom" = "${OOM[$svc]}" ] || bad "$svc: oom_score_adj $oom, expected ${OOM[$svc]}"
  [ "${CPUSET[$svc]:-}" = "" ] || [ "$cpuset" = "${CPUSET[$svc]}" ] ||
    bad "$svc: cpuset $cpuset, expected ${CPUSET[$svc]}"
  [ "${USR[$svc]:-}" = "" ] || [ "$user" = "${USR[$svc]}" ] || bad "$svc: user $user, expected ${USR[$svc]}"
  if [[ " $READ_ONLY " == *" $svc "* ]] && [ "$ro" != true ]; then bad "$svc: rootfs is not read-only"; fi

  # State: long-running services healthy, one-shots exited 0.
  if [[ " $LONG_RUNNING " == *" $svc "* ]]; then
    if [ "$state" = running ] && [ "$health" = healthy ]; then ok "$svc: running, healthy"; else bad "$svc: $state, health $health"; fi
  elif [ "$state" = exited ] && [ "$code" = 0 ]; then
    ok "$svc: one-shot exited 0"
  elif [[ " $ON_DEMAND " == *" $svc "* ]]; then
    note "$svc: on-demand one-shot $state (exit $code)"
  else
    bad "$svc: one-shot $state (exit $code)"
  fi

  # Secrets: names only, never a value (DB-5, audit M-1).
  if [ -z "${OWN[$svc]+x}" ]; then
    bad "$svc: unknown service, its environment was not checked"
  elif ! envs=$(env_state "$id") || [ -z "$envs" ]; then
    bad "$svc: could not read the environment, secrets not checked"
  else
    leaked=""
    for s in $SECRETS; do
      [[ " ${OWN[$svc]} " == *" $s "* ]] && continue
      grep -qx "$s placeholder" <<<"$envs" || leaked="$leaked $s"
    done
    if [ -n "$leaked" ]; then
      bad "$svc: not the placeholder, so possibly the real secret:$leaked"
    else
      ok "$svc: placeholders for the secrets it does not use"
    fi
    for s in ${OWN[$svc]}; do
      grep -qx "$s set" <<<"$envs" || bad "$svc: $s is missing, empty or the placeholder"
    done
    if grep -q '^INTERNAL_' <<<"$envs"; then bad "$svc: an INTERNAL_* variable is set (EXP-7)"; fi
  fi

  # Networks (EXP-5), for the services that must only be reachable inside this stack.
  if [[ " db llm ml api " == *" $svc "* ]]; then
    for n in $nets; do
      if ! internal=$(docker network inspect -f '{{.Internal}}' "$n" 2>/dev/null); then
        bad "$svc: could not inspect network $n"
        continue
      fi
      others=$(docker network inspect -f '{{range $_, $c := .Containers}}{{$c.Name}} {{end}}' "$n" 2>/dev/null |
        tr ' ' '\n' | grep -v '^$' | while read -r c; do
          p=$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' "$c" 2>/dev/null)
          [ "$p" = "$project" ] || echo "$c"
        done | sort -u | tr '\n' ' ')
      proxy=""
      if [[ " $others" == *" coolify-proxy "* ]]; then
        proxy=1
        others=$(tr ' ' '\n' <<<"$others" | grep -v -x -e coolify-proxy -e '' | tr '\n' ' ')
      fi
      if [ -n "$others" ]; then
        bad "$svc: network $n is shared with other apps: $others(docs/deploy.md step 6)"
      elif [ -n "$proxy" ]; then
        warn "$svc: network $n also has coolify-proxy, and no other app (accepted, ADR-053)"
      else
        ok "$svc: network $n only has this project's containers"
      fi
      if [ "$internal" = true ]; then
        ok "$svc: network $n is internal"
      else
        warn "$svc: network $n is NOT internal, it can carry outbound traffic (accepted, ADR-053)"
      fi
    done
  fi

  # Egress, measured. web is the control: it is meant to have a route out.
  if [ "$state" = running ] && [[ " $LONG_RUNNING " == *" $svc "* ]]; then
    EGRESS[$svc]=$(egress "$id")
  fi
done

echo "== egress (TCP connection to 1.1.1.1:443, no data sent)"
for s in db ml api llm; do
  case "${EGRESS[$s]:-unknown}" in
    open) warn "$s: CAN reach the internet (accepted for the first deploy, ADR-053)" ;;
    closed)
      if [ "${EGRESS[web]:-unknown}" = open ]; then
        ok "$s: no outbound connection (web, the control, has one)"
      else
        bad "$s: no connection, but web (the control) has none either: nothing proven"
      fi
      ;;
    *) bad "$s: egress could not be tested" ;;
  esac
done

for s in $LONG_RUNNING migrate models-init llm-init; do
  [[ " $seen " == *" $s "* ]] || bad "service $s not found in project $project"
done

echo "== host"
if swapon --show --noheadings | grep -q .; then
  ok "swap on: $(swapon --show --noheadings | tr -s ' ' | tr '\n' ';')"
else
  bad "no swap active (docs/deploy.md step 0)"
fi
swappiness=$(cat /proc/sys/vm/swappiness)
if [ "$swappiness" = 10 ]; then ok "vm.swappiness 10"; else bad "vm.swappiness $swappiness, expected 10"; fi
if docker info 2>&1 | grep -qi 'no swap limit support'; then
  bad "docker reports no swap limit support: memswap_limit is not enforced"
else
  ok "docker reports no swap-limit warning"
fi
note "$(free -m | awk 'NR==2 {print "memory MB: total " $2 ", used " $3 ", available " $7}')"
note "$(free -m | awk 'NR==3 {print "swap MB: total " $2 ", used " $3}')"

if [ "$fail" = 0 ]; then
  echo "vps-check: no failure, $warnings accepted warnings (ADR-053)"
else
  echo "vps-check: FAILED ($warnings accepted warnings besides)"
fi
exit "$fail"
