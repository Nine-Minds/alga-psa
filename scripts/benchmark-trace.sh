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
node scripts/benchmark-trace-inputs.mjs id server/next.config.mjs "$FIXED_ID"
webpack=node_modules/next/dist/compiled/webpack/bundle5.js
echo "1a8627c55931e3486fc71af9cf2d7de1f0ccf34d6011607fe05ed5404f3b77b9  $webpack" | sha256sum -c -
node scripts/benchmark-trace-inputs.mjs allocator "$webpack"
node --check "$webpack"
flight=node_modules/next/dist/build/webpack/plugins/flight-client-entry-plugin.js
echo "706cc85161af67344b454f0c32d4e0080a97910a3f6e81f71e23d181aa48cc60  $flight" | sha256sum -c -
node scripts/benchmark-trace-inputs.mjs flight "$flight"
node --check "$flight"
plugin=node_modules/next/dist/build/webpack/plugins/next-trace-entrypoints-plugin.js
collector=node_modules/next/dist/build/collect-build-traces.js
# Use the same absolute paths and private installation state for both runs.
# No prior Next or Nx output is carried over.
cp -a --reflink=auto "$root/repo" "$root/pristine"
cp -a --reflink=auto "$root/home" "$root/fresh-home"
case "$EDITION_NAME" in
  enterprise) order=(combined stock) ;;
  community) order=(stock combined) ;;
  *) exit 2 ;;
esac
for mode in "${order[@]}"; do
  cd "$root/repo"
  test ! -e server/.next
  test ! -e .nx/cache
  echo "Checking $EDITION_NAME $mode"
  echo "5c66b8c1b0046fd4dac2ce5580776c1c62c3579a0cb73780a7eeef9ce87640f9  $plugin" | sha256sum -c -
  echo "bb009f03e0137f8aa3c27066b977b905003f686bad309220d78058d77ff9e5ae  $collector" | sha256sum -c -
  if [[ "$mode" == combined ]]; then
    git apply --check "$origin/scripts/benchmark-combined.patch"
    git apply "$origin/scripts/benchmark-combined.patch"
    echo "aff6238ebf0fe79087b5ed76d33e0b84b48706e5e072fe964e30d59631fd1a4c  $plugin" | sha256sum -c -
    echo "499c7b2606f88c10a18465460d2d6f96dfab572d3116daa48e04284f3cf2a87e  $collector" | sha256sum -c -
  fi
  unset NEXT_CPU_PROF
  export TRACE_TIMES="$root/times.json" TRACE_INVENTORY="$root/graph.json" TRACE_COUNTS="$root/counts.json"
  node scripts/benchmark-trace-inputs.mjs time "$collector"
  node --check "$collector"
  start=$EPOCHREALTIME
  scripts/build-production-server.sh "$EDITION_NAME" > "$root/$mode.log" 2>&1 || {
    tail -35 "$root/$mode.log"
    exit 1
  }
  finish=$EPOCHREALTIME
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
