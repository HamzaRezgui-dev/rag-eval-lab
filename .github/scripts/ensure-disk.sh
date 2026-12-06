#!/usr/bin/env bash
# Frees runner disk space only when needed: deleting the preinstalled .NET, Android and
# GHC toolchains takes about 1 min 45 s (ml-cli image workflow, run 47638876220), so it
# runs only if less than <min GB> is available on /.
# Usage: bash .github/scripts/ensure-disk.sh <min GB>
set -euo pipefail
min_gb=${1:?usage: ensure-disk.sh <min GB>}
avail_gb=$(df --output=avail -BG / | tail -n 1 | tr -dc '0-9')
echo "available on /: ${avail_gb} GB (need ${min_gb} GB)"
if [ "$avail_gb" -lt "$min_gb" ]; then
  sudo rm -rf /usr/share/dotnet /usr/local/lib/android /opt/ghc
  df -h /
fi
