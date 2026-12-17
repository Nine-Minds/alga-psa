#!/usr/bin/env bash
# One disposable runner, two clean source paths and home directories.
# Only numeric measurements and digests leave the runner.
# The producer and consumer intentionally isolate HOME and GITHUB_WORKSPACE.
# shellcheck disable=SC2030,SC2031
set -euo pipefail
if [[ ${GITHUB_ACTIONS:-} != true || ${GITHUB_EVENT_NAME:-} != workflow_dispatch ||
      ${GITHUB_WORKFLOW:-} != 'CI build experiments' || $(git rev-parse HEAD) != "$GITHUB_SHA" ]]; then
  echo 'Expected a disposable benchmark checkout' >&2
  exit 1
fi
work=$(mktemp -d "$RUNNER_TEMP/host-trial.XXXXXXXX")
report="$RUNNER_TEMP/host-times.jsonl"
mkdir "$work/store"
for tree in clean restored; do
  mkdir -p "$work/$tree/repo" "$work/$tree/home"
  git archive HEAD | tar -xf - -C "$work/$tree/repo"
done
timed() {
  local trial=$1 start=$EPOCHREALTIME
  shift
  "$@"
  local end=$EPOCHREALTIME
  jq -cn --arg revision "$GITHUB_SHA" --arg trial "$trial" --argjson start "$start" --argjson end "$end" \
    '{revision:$revision, trial:$trial, seconds:((($end-$start)*1000|round)/1000)}' | tee -a "$report"
}

# Input inventory is a probe for this checkout, never an authorization to
# trust another workflow's output. Compute before npm rewrites the lockfile.
key() {
  (
    cd "$1/repo"
    {
      node -p 'JSON.stringify([process.platform,process.arch,process.versions,process.report.getReport().header.glibcVersionRuntime])'
      npm --version
      printf '%s\n' "${ImageOS:?}" "${ImageVersion:?}" 'npm install --include=optional --prefer-offline'
      find . -type f \( -name package.json -o -name package-lock.json -o -name .npmrc -o -name binding.gyp \
        -o -name '*puppeteerrc*' -o -name 'puppeteer.config.*' -o -path './patches/*' \
        -o -path './scripts/postinstall-patches.cjs' -o -path './scripts/lib/patch-next-flight-debug.cjs' \
        -o -path './scripts/benchmark-host-restore.sh' -o -path './.github/workflows/ci-build-experiments.yml' \) \
        -print0 | LC_ALL=C sort -z | xargs -0 sha256sum
    } | sha256sum | cut -d' ' -f1
  )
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
build() {
  local tree=$1
  if ! scripts/build-production-server.sh enterprise >"$work/$tree.log" 2>&1; then
    tail -80 "$work/$tree.log"
    return 1
  fi
  grep '^==' "$work/$tree.log"
}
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
execFileSync(ffmpeg, ['-version']);
buildSync({ stdin: {contents:'export default 42'},write:false });
JS
}
cleanKey=$(key "$work/clean")
archive="$work/store/$cleanKey.zst"
(
  cd "$work/clean"
  export HOME="$PWD/home" GITHUB_WORKSPACE="$PWD/repo"
  cd repo
  timed clean-install npm install --include=optional --prefer-offline
  cd ..
  timed pack-and-hash pack
  timed fingerprint-clean fingerprint "$work/clean.sha256"
)
jq -cn --argjson size "$(stat -c %s "$archive")" --arg key "$cleanKey" \
  --argjson chrome "$(du -sb "$work/clean/home/.cache/puppeteer" 2>/dev/null | cut -f1 || echo 0)" \
  '{snapshotBytes:$size,chromeBytes:$chrome,inputDigest:$key}' | tee -a "$report"
# The HTTP fixture contains only the local trial archive. Measure lookup and
# transfer separately. The 80 MiB/s limit is a scenario, not a registry SLA.
python3 -m http.server 18765 --bind 127.0.0.1 --directory "$work/store" &
pid=$!
trap 'kill "$pid" 2>/dev/null || true' EXIT
(
  cd "$work/restored"
  export HOME="$PWD/home" GITHUB_WORKSPACE="$PWD/repo"
  # shellcheck disable=SC2329 # invoked by timed
  lookup() {
    consumerKey=$(key "$PWD")
    test "$cleanKey" = "$consumerKey"
    url="http://127.0.0.1:18765/$consumerKey.zst"
    curl --noproxy '*' -fsSI --retry-connrefused --retry 2 "$url" > /dev/null
  }
  timed lookup lookup
  timed download curl --noproxy '*' -fsS --limit-rate 80M -o "$work/download.zst" "$url"
  timed verify-archive verify
  timed extract restore
  timed fingerprint-restored fingerprint "$work/restored.sha256"
  cmp "$work/clean.sha256" "$work/restored.sha256"
  find repo -type l -lname "$work/clean/*" -print > "$work/nonportable-links"
  test ! -s "$work/nonportable-links"
)
kill "$pid"
trap - EXIT
# Check both paths before spending time compiling either tree.
for tree in restored clean; do
  (
    cd "$work/$tree"
    export HOME="$PWD/home" GITHUB_WORKSPACE="$PWD/repo"
    cd repo
    probeStatus=0
    probe || probeStatus=$?
    jq -cn --arg tree "$tree" --argjson result "$probeStatus" '{tree:$tree,nativeExit:$result}' | tee -a "$report"
    echo "$probeStatus" > "$work/$tree.native"
  )
done
test "$(cat "$work/clean.native")" = 0
test "$(cat "$work/restored.native")" = 0
# Compile the restored tree first so a successful control cannot warm it.
for tree in restored clean; do
  (
    cd "$work/$tree"
    export HOME="$PWD/home" GITHUB_WORKSPACE="$PWD/repo"
    cd repo
    timed "build-$tree" build "$tree"
    inspect > "$work/$tree.json"
    jq -c --arg tree "$tree" '. + {tree:$tree}' "$work/$tree.json" | tee -a "$report"
  )
done
cmp "$work/clean.json" "$work/restored.json"
echo 'Matched dependency fingerprints, native probes, emitted routes and trace inventories.' >> "$GITHUB_STEP_SUMMARY"
