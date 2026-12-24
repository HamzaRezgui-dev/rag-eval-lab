#!/usr/bin/env bash
# Release bundle round trip against a RUNNING stack (ADR-022, ADR-051): the deploy path
# with real bge vectors on the ci subset. Used by the e2e job in ci.yml after everything
# else; locally only against a throwaway compose project:
#
#   COMPOSE="docker compose -p rag-eval-lab-rt" OPS_PASSWORD=... CLI_UID=$(id -u) \
#     CLI_GID=$(id -g) bash .github/scripts/bundle-roundtrip.sh
#
# Needs: stack up with SERVE_SUBSET=ci, ci ingested and embedded with bge, stored eval runs
# on ci including a dense bge one (the ANN parity reference). It DELETES the template's
# ci corpus to prove that search is then served from the release: never run it against a
# database you care about.
#
# 1. ml-cli exports the ci bundle into ./bundles; its sha256 goes into a throwaway
#    releases dir (in production it is committed and baked into the image).
# 2. ops imports it into rag_rN, verifies and activates it.
# 3. The template's ci corpus is deleted; dense search through web must succeed three
#    times in a row within 150 s (pools roll over in 60 s), so ml and api read rag_rN.
# 4. A second import of the same bundle is a no-op.
# 5. Switch to `rag`: both runtime roles point at it again, the release is inactive.
# 6. Retries (ADR-051 amendment): importing the replaced release again exits 3 and switches
#    nothing; `rollback --to` it works, and a second time is a no-op. Ends on `rag`.
set -euo pipefail
COMPOSE=${COMPOSE:-docker compose}
WEB=${WEB_URL:-http://127.0.0.1:3000}
: "${OPS_PASSWORD:?OPS_PASSWORD must be set}"
name="ci-roundtrip-$$.tar"
work=$(mktemp -d)
trap 'rm -rf "$work"; rm -f "bundles/$name" "bundles/$name.sha256"' EXIT
mkdir -p "$work/releases"
chmod 755 "$work" "$work/releases"

now() { date +%s; }
# js FILE EXPR: evaluate EXPR with the file's JSON as `r` (node, already needed for the
# smoke script; jq is not on every dev machine).
js() { node -e "const r = JSON.parse(require('fs').readFileSync(process.argv[1], 'utf8')); \
const v = ($2); console.log(typeof v === 'string' ? v : JSON.stringify(v));" "$1"; }
ops() {
  $COMPOSE run --rm --no-deps -v "$work/releases:/releases:ro" -e RELEASES_DIR=/releases \
    ops "$@"
}

t=$(now)
$COMPOSE --profile tools run --rm --no-deps ml-cli bundle export --subset ci \
  --out "/bundles/$name" > "$work/export.json"
js "$work/export.json" '({bytes: r.bytes, runs: r.runs, parity: r.parity, seconds: r.seconds})'
sha=$(js "$work/export.json" r.sha256)
cp "bundles/$name.sha256" "$work/releases/ci.sha256"
chmod 644 "$work/releases/ci.sha256"
echo "export: $(($(now) - t)) s"

t=$(now)
ops bundle import "/bundles/$name" "$sha" --by ci > "$work/import.json"
js "$work/import.json" '({schema: r.schema, timings: r.timings, parity: r.checks.ann_parity,
  fts: r.checks.fts.replay, activation: r.activation})'
schema=$(js "$work/import.json" r.schema)
test "$(js "$work/import.json" r.activation.active)" = "$schema"
activated=$(now)
echo "import + activate: $((activated - t)) s"

$COMPOSE exec -T -e PGPASSWORD="$OPS_PASSWORD" db psql -X -q -v ON_ERROR_STOP=1 \
  -h 127.0.0.1 -U ops -d rag -c "DELETE FROM rag.corpus WHERE subset = 'ci'"
ok=0
until [ "$ok" -ge 3 ]; do
  if node .github/scripts/dense-smoke.mjs "$WEB" > "$work/smoke.txt" 2>&1; then
    ok=$((ok + 1))
  else
    ok=0
    if [ "$(now)" -gt $((activated + 150)) ]; then
      cat "$work/smoke.txt"
      echo "::error title=bundle round trip::search not served from $schema within 150 s"
      exit 1
    fi
    sleep 2
  fi
done
cat "$work/smoke.txt"
echo "dense search served from $schema (template emptied): $(($(now) - activated)) s after activation"

ops bundle import "/bundles/$name" "$sha" --by ci > "$work/again.json"
again=$(js "$work/again.json" r.skipped)
[[ "$again" == "already imported"* ]] || { echo "second import was not a no-op: $again"; exit 1; }
echo "second import: $again"

# Steps 5 and 6 use the same switch as step 2, whose effect on the running pools step 3
# already observed, so only the role settings and the release log are checked here
# (waiting for the pools again would add up to a minute to every CI run).
# expect_live SCHEMA STATUS: both runtime roles read SCHEMA; the release has STATUS.
expect_live() {
  ops bundle status > "$work/status.json"
  js "$work/status.json" \
    '({paths: r.runtime_search_path, releases: r.releases.map((x) => x.schema + " " + x.status)})'
  test "$(js "$work/status.json" 'r.runtime_search_path.ml_ro + "|" + r.runtime_search_path.api_ro')" \
    = "$1, public|$1, public"
  test "$(S="$schema" js "$work/status.json" \
    'r.releases.find((x) => x.schema === process.env.S).status')" = "$2"
}
ops bundle activate rag --by ci > "$work/activate.json"
js "$work/activate.json" r
expect_live rag inactive
echo "switched to rag; $schema kept as inactive"

rc=0
ops bundle import "/bundles/$name" "$sha" --by ci > "$work/stale.txt" 2>&1 || rc=$?
cat "$work/stale.txt"
test "$rc" = 3 || { echo "stale import: exit $rc, expected 3"; exit 1; }
expect_live rag inactive
echo "stale import of $schema refused, rag still active"

for changed in true false; do
  ops bundle rollback --to "$schema" --by ci > "$work/rollback.json"
  js "$work/rollback.json" r
  test "$(js "$work/rollback.json" r.changed)" = "$changed"
done
expect_live "$schema" active
echo "rolled back to $schema; the repeated rollback was a no-op"
ops bundle activate rag --by ci > /dev/null
