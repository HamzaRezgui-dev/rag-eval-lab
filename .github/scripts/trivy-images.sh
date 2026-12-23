#!/usr/bin/env bash
# Trivy policy for the deployable images: fixable HIGH and CRITICAL fail. Used by the
# `images` and `publish` jobs, so both apply the same policy and the same waivers.
#   TRIVY_IMAGE=... bash .github/scripts/trivy-images.sh db migrate ml api web llm
# Scans <IMAGE_PREFIX>/<name>:dev (default rag-eval-lab). A waiver file
# .github/trivy-waivers/<name>.yaml applies to that image only (ADR-052).
# TRIVY_CACHE: docker volume or directory for the vulnerability DB (default: none kept).
set -euo pipefail

: "${TRIVY_IMAGE:?set TRIVY_IMAGE (pinned by digest in ci.yml)}"
[ "$#" -gt 0 ] || { echo "usage: trivy-images.sh <image name>..." >&2; exit 2; }
prefix="${IMAGE_PREFIX:-rag-eval-lab}"
github="$(cd "$(dirname "$0")/.." && pwd)"
out="$(mktemp -d)"
cache=()
[ -z "${TRIVY_CACHE:-}" ] || cache=(-v "$TRIVY_CACHE:/root/.cache")

status=0
# One container scans every image, so the vulnerability DB is downloaded once. For an image
# with a waiver file it also writes the unfiltered result, for the waiver check below.
docker run --rm -v /var/run/docker.sock:/var/run/docker.sock:ro \
  -v "$github/trivy-waivers:/waivers:ro" -v "$out:/out" "${cache[@]}" \
  -e PREFIX="$prefix" --entrypoint sh "$TRIVY_IMAGE" -c '
    status=0
    # The image list is expanded once here, so `set --` below can hold the Trivy options.
    for img in "$@"; do
      ref="$PREFIX/$img:dev"
      set -- --quiet --scanners vuln --severity HIGH,CRITICAL --ignore-unfixed
      waiver="/waivers/$img.yaml"
      if [ -f "$waiver" ]; then
        trivy image "$@" --format json --output "/out/$img.json" "$ref" || status=1
        set -- "$@" --ignorefile "$waiver"
      fi
      trivy image "$@" --exit-code 1 "$ref" || status=1
    done
    exit $status' trivy "$@" || status=1

for img in "$@"; do
  waiver="$github/trivy-waivers/$img.yaml"
  [ -f "$waiver" ] || continue
  python3 "$github/scripts/trivy-waivers.py" "$waiver" < "$out/$img.json" || status=1
done
exit "$status"
