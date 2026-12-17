#!/usr/bin/env bash
set -euo pipefail
[[ "$GITHUB_ACTIONS" == true && "$GITHUB_EVENT_NAME" == workflow_dispatch ]]
[[ "$GITHUB_WORKFLOW" == 'CI build experiments' && "$(git rev-parse HEAD)" == "$GITHUB_SHA" ]]
[[ "$EDITION_NAME" == community || "$EDITION_NAME" == enterprise ]]
mkdir "$RUNNER_TEMP/measurements"
export TRACE_AUDIT_LOG="$RUNNER_TEMP/trace-audit.jsonl"
npm install --include=optional --prefer-offline
build=node_modules/next/dist/build
plugin="$build/webpack/plugins/next-trace-entrypoints-plugin.js"
collector="$build/collect-build-traces.js"
mkdir "$RUNNER_TEMP/stock"
cp "$plugin" "$collector" "$RUNNER_TEMP/stock/"
git apply --check scripts/benchmark-trace.patch
git apply scripts/benchmark-trace.patch
python3 scripts/benchmark-trace-audit.py "$RUNNER_TEMP/stock" "$build"
node --check "$plugin"
node --check "$collector"
scripts/build-production-server.sh "$EDITION_NAME" > "$RUNNER_TEMP/build.log" 2>&1 || {
  tail -35 "$RUNNER_TEMP/build.log"
  exit 1
}
grep '^==' "$RUNNER_TEMP/build.log"
node scripts/benchmark-trace-audit.mjs
