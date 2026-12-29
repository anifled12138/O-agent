#!/usr/bin/env bash
set -euo pipefail
for attempt in {1..30}; do
  if ./node deploy/probe.mjs health 2>/dev/null; then
    exec ./node deploy/probe.mjs smoke
  fi
  sleep 1
done
echo "Cloud health probe timed out" >&2
exit 1
