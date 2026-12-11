#!/usr/bin/env bash
# smoke-test.sh — verifikasjon uten Slack/GitHub/llama.cpp (M1-tilkoblinger).
#
# 1. typecheck + enhets tester
# 2. shell-syntaxsjekk av alle skript
# 3. DRY_RUN-start av serveren: config, logger, synk-tråd og
#    agent-wiring initieres uten ekstern I/O.
set -euo pipefail

HER=$(cd "$(dirname "$0")/.." && pwd)
cd "$HER"

echo "== 1. Typecheck =="
npm run typecheck

echo "== 2. Enhets tester =="
npm test

echo "== 3. Skript-syntaxsjekk =="
for f in scripts/*.sh; do
  bash -n "$f" && echo "ok: $f"
done

echo "== 4. Bygg =="
npm run build

echo "== 5. DRY_RUN-start (integrasjon uten ekstern I/O) =="
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
DRY_RUN=1 \
  LOG_FILE="$TMP/server.log" \
  KODEBASE_DIR="$TMP/kodebase" \
  GITHUB_ORG=test-org \
  GITHUB_TOKEN=dummy \
  node dist/index.js
grep -q '"type":"sync"' "$TMP/server.log" && echo "ok: sync-hendelse logget til ndjson"
grep -q '"type":"startup"' "$TMP/server.log" && echo "ok: startup-hendelse logget til ndjson"
! grep -q 'dummy' "$TMP/server.log" && echo "ok: token ikke lekket til logg"

echo "== Smoke-test OK =="
