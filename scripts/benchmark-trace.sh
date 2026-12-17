#!/usr/bin/env bash
# Only this disposable runner sees the two dependency trees or the emits.
set -euo pipefail
[[ "$GITHUB_ACTIONS" == true && "$GITHUB_EVENT_NAME" == workflow_dispatch ]]
[[ "$GITHUB_WORKFLOW" == 'CI build experiments' && "$(git rev-parse HEAD)" == "$GITHUB_SHA" ]]
origin=$PWD
export FIXED_ID
FIXED_ID="build-$(git show -s --format=%ct HEAD)000"
root=$(mktemp -d "$RUNNER_TEMP/trace-pair.XXXXXXXX")
mkdir "$root/repo" "$root/home" "$RUNNER_TEMP/measurements"
git archive HEAD | tar -xf - -C "$root/repo"
export HOME="$root/home" GITHUB_WORKSPACE="$root/repo"
cd "$root/repo"
npm install --include=optional --prefer-offline
node scripts/benchmark-trace-inputs.mjs id server/next.config.mjs "$FIXED_ID"
plugin=node_modules/next/dist/build/webpack/plugins/next-trace-entrypoints-plugin.js
collector=node_modules/next/dist/build/collect-build-traces.js
# Use the same absolute paths and private installation state for both runs.
# No prior Next or Nx output is carried over.
cp -a --reflink=auto "$root/repo" "$root/pristine"
cp -a --reflink=auto "$root/home" "$root/fresh-home"
case "$EDITION_NAME" in
  enterprise) order=(candidate control) ;;
  community) order=(control candidate) ;;
  *) exit 2 ;;
esac
for mode in "${order[@]}"; do
  cd "$root/repo"
  test ! -e server/.next
  test ! -e .nx/cache
  echo "Checking $EDITION_NAME $mode"
  echo "5c66b8c1b0046fd4dac2ce5580776c1c62c3579a0cb73780a7eeef9ce87640f9  $plugin" | sha256sum -c -
  echo "bb009f03e0137f8aa3c27066b977b905003f686bad309220d78058d77ff9e5ae  $collector" | sha256sum -c -
  if [[ "$mode" == candidate ]]; then
    git apply --check "$origin/scripts/benchmark-trace.patch"
    git apply "$origin/scripts/benchmark-trace.patch"
    echo "aff6238ebf0fe79087b5ed76d33e0b84b48706e5e072fe964e30d59631fd1a4c  $plugin" | sha256sum -c -
    echo "36ad99cc6260ed24fd72bf5d413b858d7ad36c2610cf6dc9ac9c55e2c66911ad  $collector" | sha256sum -c -
  fi
  unset NEXT_CPU_PROF
  export TRACE_TIMES="$root/times-$mode.json"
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
  mv repo "$mode"
  mv home "$mode-home"
  if [[ -d pristine ]]; then
    mv pristine repo
    mv fresh-home home
  fi
done
cd "$origin"
node scripts/benchmark-trace.mjs compare "$root"
