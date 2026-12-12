#!/bin/bash
# llm entrypoint (threat model EXP-9, CFG-6): fail closed instead of serving an open
# generator. The API key comes from the environment only (never argv, so it is not in
# `docker inspect` args), and no LLAMA_ARG_* variable may change the committed flags.
set -euo pipefail
key="${LLAMA_API_KEY:-}"
if [ "${#key}" -lt 32 ]; then
  echo "llm: refusing to start: LLAMA_API_KEY must be set (32+ characters)" >&2
  exit 64
fi
if env | grep -q '^LLAMA_ARG_'; then
  echo "llm: refusing to start: LLAMA_ARG_* variables are not allowed (EXP-9)" >&2
  exit 64
fi
exec /app/llama-server "$@"
