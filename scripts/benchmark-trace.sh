#!/usr/bin/env bash
# Only this disposable runner sees the two dependency trees or the emits.
set -euo pipefail
[[ "$GITHUB_ACTIONS" == true && "$GITHUB_EVENT_NAME" == workflow_dispatch ]]
[[ "$GITHUB_WORKFLOW" == 'CI build experiments' && "$(git rev-parse HEAD)" == "$GITHUB_SHA" ]]
origin=$PWD
export FIXED_ID
# Use the identical ID from the first crossover trial.
FIXED_ID=build-1797531334000
root=$(mktemp -d "$RUNNER_TEMP/trace-pair.XXXXXXXX")
mkdir "$root/repo" "$root/home" "$RUNNER_TEMP/measurements"
git archive HEAD | tar -xf - -C "$root/repo"
export ACTION_ORDER_DIR="$root/order" TRACE_TOOL_DIR="$origin/scripts"
mkdir -p "$ACTION_ORDER_DIR/inputs" "$ACTION_ORDER_DIR/verified"
export HOME="$root/home" GITHUB_WORKSPACE="$root/repo"
cd "$root/repo"
npm install --include=optional --prefer-offline
node --test .github/ci/next-tracing/parity.test.mjs
plugin=node_modules/next/dist/build/webpack/plugins/next-trace-entrypoints-plugin.js
collector=node_modules/next/dist/build/collect-build-traces.js
# Use the same absolute paths and private installation state for both runs.
# No prior Next or Nx output is carried over.
cp -a --reflink=auto "$root/repo" "$root/pristine"
cp -a --reflink=auto "$root/home" "$root/fresh-home"
# Local production warm-up. A fresh builder has no reusable cache from
# the other side. Keep both exports inside that disposable builder.
runtime_start() {
  local recipe=$1
  BUILDER="trace-$GITHUB_RUN_ID-$mode"
  export DOCKER_CONFIG="$root/docker-$mode"
  mkdir -m 700 "$DOCKER_CONFIG"
  docker buildx create --driver docker-container --name "$BUILDER" --bootstrap
  prefix() {
    local round=$1 metadata="$root/$mode-$1.json"
    local began=$EPOCHREALTIME
    timeout --kill-after=15s 5m docker buildx build --builder "$BUILDER" \
      --platform linux/amd64 --file "$2" --target runtime-dependencies \
      --provenance=false --metadata-file "$metadata" \
      --output type=image,push=false,compression=gzip,compression-level=1 . || return 1
    local finished=$EPOCHREALTIME
    jq -ce --argjson begin "$began" --argjson end "$finished" \
      '{begin:$begin,end:$end,manifest:."containerimage.digest",config:."containerimage.config.digest"}
        | select((.manifest | test("^sha256:[0-9a-f]{64}$")) and (.config | test("^sha256:[0-9a-f]{64}$")))' \
      "$metadata" > "$root/$mode-$round-proof.json"
  }
  start=$EPOCHREALTIME
  prefix cold "$recipe" > "$root/$mode-buildkit.log" 2>&1 &
  warm_pid=$!
}
runtime_finish() {
  local recipe=$1
  if ! wait "$warm_pid"; then
    echo "Local runtime-dependencies export failed" >&2
    tail -15 "$root/$mode-buildkit.log" >&2
    exit 1
  fi
  prefix repeat "$recipe"
  jq -ces --arg edition "$EDITION_NAME" --arg mode "$mode" --arg revision "$GITHUB_SHA" \
    --arg run "$GITHUB_RUN_ID" --argjson attempt "$GITHUB_RUN_ATTEMPT" \
    'select(length==2 and .[0].manifest==.[1].manifest and .[0].config==.[1].config)
     | {edition:$edition,mode:$mode,revision:$revision,run:$run,attempt:$attempt,cold:.[0],repeat:.[1]}' \
    "$root/$mode-cold-proof.json" "$root/$mode-repeat-proof.json" > "$root/runtime-$mode.json" || return 1
  docker buildx rm "$BUILDER"
  unset DOCKER_CONFIG
}

case "$EDITION_NAME" in
  enterprise) recipe=ee/server/Dockerfile ;;
  community) recipe=Dockerfile ;;
  *) exit 2 ;;
esac
for mode in combined stock; do
  cd "$root/repo"
  test ! -e server/.next
  test ! -e .nx/cache
  echo "Checking $EDITION_NAME $mode"
  echo "5c66b8c1b0046fd4dac2ce5580776c1c62c3579a0cb73780a7eeef9ce87640f9  $plugin" | sha256sum -c -
  echo "bb009f03e0137f8aa3c27066b977b905003f686bad309220d78058d77ff9e5ae  $collector" | sha256sum -c -
  # Only this private installation is writable. Check all stock hashes
  # before instrumenting the Webpack allocator on each fresh side.
  node --input-type=module - "$mode" <<'JS'
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { prepare } from './.github/ci/next-tracing/prepare.mjs';
const files = prepare(process.cwd());
assert.ok(files);
assert.equal(Object.keys(files).length, 2);
for (const { path, stock, candidate } of Object.values(files)) {
  assert.deepEqual(readFileSync(path), stock);
  if (process.argv[2] === 'combined') writeFileSync(path, candidate);
}
JS
  if [[ "$mode" == combined ]]; then
    echo "aff6238ebf0fe79087b5ed76d33e0b84b48706e5e072fe964e30d59631fd1a4c  $plugin" | sha256sum -c -
    echo "499c7b2606f88c10a18465460d2d6f96dfab572d3116daa48e04284f3cf2a87e  $collector" | sha256sum -c -
  fi
  node scripts/benchmark-trace-inputs.mjs id server/next.config.mjs "$FIXED_ID"
  webpack=node_modules/next/dist/compiled/webpack/bundle5.js
  echo "1a8627c55931e3486fc71af9cf2d7de1f0ccf34d6011607fe05ed5404f3b77b9  $webpack" | sha256sum -c -
  node scripts/benchmark-trace-inputs.mjs allocator "$webpack"
  node --check "$webpack"
  flight=node_modules/next/dist/build/webpack/plugins/flight-client-entry-plugin.js
  echo "706cc85161af67344b454f0c32d4e0080a97910a3f6e81f71e23d181aa48cc60  $flight" | sha256sum -c -
  node scripts/benchmark-trace-inputs.mjs flight "$flight"
  node --check "$flight"
  unset NEXT_CPU_PROF
  export TRACE_TIMES="$root/times.json" TRACE_INVENTORY="$root/graph.json" TRACE_COUNTS="$root/counts.json"
  node scripts/benchmark-trace-inputs.mjs time "$collector"
  node --check "$collector"
  runtime_start "$recipe"
  scripts/build-production-server.sh "$EDITION_NAME" > "$root/$mode.log" 2>&1 || {
    tail -35 "$root/$mode.log"
    exit 1
  }
  finish=$EPOCHREALTIME
  runtime_finish "$recipe"
  export TRACE_RUNTIME="$root/runtime-$mode.json"
  test "$(cat server/.next/BUILD_ID)" = "$FIXED_ID"
  grep '^==' "$root/$mode.log"
  node scripts/benchmark-trace.mjs "$mode" "$start" "$finish"
  cd "$root"
  mv graph.json "graph-$mode.json"
  mv times.json "times-$mode.json"
  mv counts.json "counts-$mode.json"
  mv repo "$mode"
  mv home "$mode-home"
  if [[ -d pristine ]]; then
    touch "$ACTION_ORDER_DIR/replay"
    mv pristine repo
    mv fresh-home home
  fi
done
cd "$origin"
node scripts/benchmark-trace.mjs compare "$root"
