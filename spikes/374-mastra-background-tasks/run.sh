#!/usr/bin/env bash
# SPIKE #374 runner. Throwaway. Requires local Postgres (see the backlog note).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
export DATABASE_URL="${DATABASE_URL:-postgresql://spike:spike@127.0.0.1:5432/tourbillon_spike}"
export PGPASSWORD="${PGPASSWORD:-spike}"
export NODE_PATH="$ROOT/packages/mastra/node_modules:$ROOT/packages/scheduler/node_modules:$ROOT/packages/db/node_modules:$ROOT/apps/web/node_modules:$ROOT/node_modules${NODE_PATH:+:$NODE_PATH}"
exec node --import "$ROOT/packages/mastra/node_modules/tsx/dist/loader.mjs" --test --test-force-exit --test-timeout 120000 \
  "$ROOT/spikes/374-mastra-background-tasks/current-bridge.test.ts" \
  "$ROOT/spikes/374-mastra-background-tasks/mastra-181-proof.test.ts"
