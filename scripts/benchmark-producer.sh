#!/usr/bin/env bash
# One disposable runner with separate producer, consumer and control directories.
# Only timing, digest and fixture outcomes leave the runner.
# The producer and consumer intentionally isolate HOME.
# shellcheck disable=SC2030,SC2031
set -euo pipefail
if [[ ${GITHUB_ACTIONS:-} != true || ${GITHUB_EVENT_NAME:-} != workflow_dispatch ||
      ${GITHUB_WORKFLOW:-} != 'CI build experiments' || $(git rev-parse HEAD) != "$GITHUB_SHA" ]]; then
  echo 'Expected a disposable benchmark checkout' >&2
  exit 1
fi
work=$(mktemp -d "$RUNNER_TEMP/host-trial.XXXXXXXX")
report="$RUNNER_TEMP/producer-times.jsonl"
mkdir "$work/store"
timed() {
  local trial=$1 start=$EPOCHREALTIME
  shift
  "$@" || return $?
  local end=$EPOCHREALTIME
  jq -cn --arg revision "$GITHUB_SHA" --arg trial "$trial" --argjson start "$start" --argjson end "$end" \
    '{revision:$revision, trial:$trial, seconds:((($end-$start)*1000|round)/1000)}' | tee -a "$report"
}

inputs() {
  find repo -name node_modules -type d -prune -print0
  printf 'repo/package-lock.json\0'
  if [[ -d home/.cache/puppeteer ]]; then printf 'home/.cache/puppeteer\0'; fi
}
fingerprint() {
  inputs | LC_ALL=C sort -z | tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner \
    -cf - --null -T - | sha256sum | cut -d' ' -f1 > "$1"
}
pack() {
  inputs | tar -cf - --null -T - | zstd -q -1 -T2 -o "$archive"
  sha256sum "$archive" | cut -d' ' -f1 > "$work/trusted.sha256"
}
restore() {
  zstd -qd -c "$work/download.zst" | tar -xf -
}
verify() {
  printf '%s  %s\n' "$(cat "$work/trusted.sha256")" "$work/download.zst" | sha256sum -c -
}
probe() {
  node --input-type=module <<'JS'
import {existsSync, realpathSync} from 'node:fs';
import {resolve} from 'node:path';
import {execFileSync} from 'node:child_process';
import puppeteer from 'puppeteer';
import ffmpeg from 'ffmpeg-static';
import {buildSync} from 'esbuild';
const chrome = await puppeteer.executablePath();
if (!existsSync(chrome) || !realpathSync(chrome).startsWith(process.env.HOME + '/')) throw Error('Missing local Puppeteer install');
execFileSync(chrome, ['--version']);
if (realpathSync('node_modules/@alga-psa/core') !== realpathSync(resolve('packages/core'))) throw Error('Workspace link escaped checkout');
if (realpathSync('node_modules/.bin/alga-migrate') !== realpathSync(resolve('packages/migration-cli/bin/alga-migrate.mjs'))) throw Error('Missing or redirected migration CLI');
execFileSync(ffmpeg, ['-version']);
buildSync({ stdin: {contents:'export default 42'},write:false });
JS
}
fixture="$PWD/scripts/producer-fixture.py"
prepare() {
  mkdir -p "$work/$1/home" "$work/$1/repo"
}
install() {
  # Keep both installations isolated from runner credentials and npm caches.
  env -i HOME="$HOME" PATH="$PATH" CI=true LANG=C.UTF-8 npm install --include=optional --prefer-offline
}
prepare producer
start=$EPOCHREALTIME
python3 "$fixture" project "$PWD" "$work/producer/repo" > "$work/input"
input=$(cat "$work/input")
archive="$work/store/$input.zst"
(
  cd "$work/producer"
  export HOME="$PWD/home"
  cd repo
  timed projected-install install
  timed native-producer probe
  cd ..
  timed check-links python3 "$fixture" links "$PWD"
  timed pack-and-hash pack
  timed fingerprint-producer fingerprint "$work/producer.sha256"
)
jq -cn --argjson start "$start" --argjson finish "$EPOCHREALTIME" --argjson bytes "$(stat -c %s "$archive")" \
  '{producerSeconds:($finish-$start),bytes:$bytes}' | tee -a "$report"
# Do not publish or reuse any files outside this job. Simulate a transfer to
# a second path and verify against the independent producer receipt.
for tree in consumer control; do
  prepare "$tree"
  git archive HEAD | tar -xf - -C "$work/$tree/repo"
  test "$input" = "$(python3 "$fixture" key "$work/$tree/repo")"
done
# Match the earlier bandwidth scenario. Serve solely from this job's private
# scratch directory and require the original digest before unpacking.
python3 -m http.server 18765 --bind 127.0.0.1 --directory "$work/store" &
pid=$!
trap 'kill "$pid" 2>/dev/null || true' EXIT
timed download curl --noproxy '*' -fsS --limit-rate 80M --retry-connrefused --retry 2 \
  -o "$work/download.zst" "http://127.0.0.1:18765/$input.zst"
kill "$pid"
trap - EXIT
(
  cd "$work/consumer"
  export HOME="$PWD/home"
  timed verify-archive verify
  timed restore restore
  timed consumer-links python3 "$fixture" links "$PWD"
  timed consumer-fingerprint fingerprint "$work/consumer.sha256"
  cmp "$work/producer.sha256" "$work/consumer.sha256"
  (cd repo && timed native-consumer probe)
)
# Use a separate full source control. Validate its
# independent result against the manifest-only installation, including links.
(
  cd "$work/control"
  export HOME="$PWD/home"
  cd repo
  timed clean-install install
  timed native-control probe
  cd ..
  timed control-fingerprint fingerprint "$work/control.sha256"
  if ! cmp "$work/control.sha256" "$work/producer.sha256"; then
    python3 "$fixture" compare "$work/producer" "$work/control" | tee -a "$report"
    exit 1
  fi
)
echo '{"cleanMatchesProjection":true,"restoreVerified":true}' | tee -a "$report"

inspect() {
  node --input-type=module <<'JS'
import { inspectBuild } from './scripts/lib/compiler-benchmark.mjs';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
const {routeCount, routeDigest} = inspectBuild('server/.next','benchmark-host-restore-absent');
const traces = ['next-server','next-minimal-server'].map(name =>
  JSON.parse(readFileSync('server/.next/'+name+'.js.nft.json','utf8')).files.sort());
const traceDigest = createHash('sha256').update(JSON.stringify(traces)).digest('hex');
console.log(JSON.stringify({routeCount,routeDigest,traceDigest,traceSizes:traces.map(t=>t.length)}));
JS
}

# No shared build output. Compile the restored installation first. The
# independent control receives a fresh checkout and home, with no .next or Nx.
export TRIAL_SOURCE="$PWD"
for tree in consumer control; do
  (
    cd "$work/$tree/repo"
    test ! -e server/.next
    test ! -e .nx/cache
    export TRIAL_HOME="$work/$tree/home" GITHUB_WORKSPACE="$PWD"
    df -h .
    if [[ "$tree" == consumer ]]; then
      timed combined-build node scripts/benchmark-combined.mjs
    else
      export HOME="$TRIAL_HOME"
      timed control-compile scripts/build-production-server.sh community > "$work/control-build.log" 2>&1 || {
        tail -40 "$work/control-build.log"
        exit 1
      }
    fi
    inspect > "$work/$tree.json"
    jq -c --arg tree "$tree" '. + {tree:$tree}' "$work/$tree.json" | tee -a "$report"
  )
done
cmp "$work/control.json" "$work/consumer.json"
echo 'Community dependency fingerprints, native probes, emitted routes and trace inventories matched.' >> "$GITHUB_STEP_SUMMARY"
