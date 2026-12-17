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
  "$@"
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
prepare mutations
git archive HEAD | tar -xf - -C "$work/mutations/repo"
python3 "$fixture" challenge "$work/mutations/repo" "$input" | tee -a "$report"
cp "$archive" "$work/download.zst"
# Corrupt one byte without changing the length and fail before any extraction.
python3 - "$work/download.zst" <<'PY'
import sys
with open(sys.argv[1],'r+b') as f:
    byte = f.read(1)[0]
    f.seek(0)
    f.write(bytes([byte ^ 1]))
PY
if verify 2>/dev/null; then echo 'Damaged transfer accepted' >&2; exit 1; fi
echo '{"challenge":"damaged archive","eligible":false}' | tee -a "$report"
cp "$archive" "$work/download.zst"
(
  cd "$work/consumer"
  export HOME="$PWD/home"
  timed verify-archive verify
  timed restore restore
  timed consumer-links python3 "$fixture" links "$PWD"
  timed consumer-fingerprint fingerprint "$work/consumer.sha256"
  cmp "$work/producer.sha256" "$work/consumer.sha256"
  (cd repo && timed native-consumer probe)
  # Exercise the restored tree check with a displaced lifecycle file and
  # a redirected workspace link. Only the disposable consumer is modified.
  mv home/.cache/puppeteer home/.cache/displaced
  if python3 "$fixture" links "$PWD" 2>/dev/null; then exit 1; fi
  mv home/.cache/displaced home/.cache/puppeteer
  echo '{"challenge":"missing external lifecycle output","eligible":false}' | tee -a "$report"
  mv repo/node_modules/@alga-psa/core repo/node_modules/@alga-psa/core.saved
  ln -s "$work/producer/repo/packages/core" repo/node_modules/@alga-psa/core
  if python3 "$fixture" links "$PWD" 2>/dev/null; then exit 1; fi
  echo '{"challenge":"redirected workspace","eligible":false}' | tee -a "$report"
)
# A rejected snapshot requires a clean full source install. Validate that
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
