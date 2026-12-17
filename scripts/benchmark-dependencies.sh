#!/usr/bin/env bash
# Run only on a disposable Linux runner. Keep the checkout immutable, and
# never publish the snapshot, installed code or a mutable image tag.
set -euo pipefail
if [[ ${GITHUB_ACTIONS:-} != true || ${GITHUB_EVENT_NAME:-} != workflow_dispatch ||
      ${GITHUB_WORKFLOW:-} != 'CI build experiments' || $(git rev-parse HEAD) != "$GITHUB_SHA" ]]; then
  echo 'Expected a disposable benchmark checkout' >&2
  exit 1
fi
work=$(mktemp -d "$RUNNER_TEMP/dependency-trial.XXXXXXXX")
# Reclaim disk before the image trials, including after a failed probe.
trap 'rm -rf -- "${work:?}"' EXIT
report="$RUNNER_TEMP/dependency-times.jsonl"
exec 3>>"$GITHUB_STEP_SUMMARY"
echo "### Dependency measurements on $GITHUB_SHA" >&3
printf '\n| Trial | Seconds |\n|---|---:|\n' >&3

timed() {
  local label=$1 start=$EPOCHREALTIME
  shift
  "$@"
  local end=$EPOCHREALTIME
  jq -cn --arg revision "$GITHUB_SHA" --arg trial "$label" --argjson start "$start" --argjson end "$end" \
    '{revision:$revision, trial:$trial, seconds:((($end-$start)*1000|round)/1000)}' >> "$report"
  tail -1 "$report" | jq -r '"| \(.trial) | \(.seconds) |"' >&3
}

# The second install has the same clean source inputs and a warm npm cache.
# Keep script downloads and native postinstall hooks enabled in both.
for tree in cold warm restored; do
  mkdir "$work/$tree"
  git archive HEAD | tar -xf - -C "$work/$tree"
done
export npm_config_cache="$work/npm"
for tree in cold warm; do
  (
    cd "$work/$tree"
    timed "npm-$tree" npm install --include=optional --prefer-offline
  )
done

# Account for nested workspace dependencies, links, permissions, binaries
# and the rewritten lockfile. Normalize owner and time only for comparison.
inputs() {
  find . -name node_modules -type d -prune -print0
  printf './package-lock.json\0'
}
fingerprint() {
  inputs | LC_ALL=C sort -z | tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner \
    -cf - --null -T - | sha256sum | cut -d' ' -f1
}
pack() {
  inputs | tar -cf - --null -T - | zstd -q -1 -T2 -o "$work/deps.tar.zst"
}
restore() {
  zstd -qd -c "$work/deps.tar.zst" | tar -xf -
}
(
  cd "$work/warm"
  test -x node_modules/.bin/next
  timed pack pack
  fingerprint > "$work/original.sha256"
)
(
  cd "$work/restored"
  timed restore restore
  fingerprint > "$work/restored.sha256"
  cmp "$work/original.sha256" "$work/restored.sha256"
  node_modules/.bin/next --version
)
(
  cd "$work/cold"
  fingerprint > "$work/cold.sha256"
)
matched=false
if cmp -s "$work/cold.sha256" "$work/original.sha256"; then matched=true; fi
size=$(stat -c %s "$work/deps.tar.zst")
jq -cn --arg revision "$GITHUB_SHA" --argjson bytes "$size" --argjson matched "$matched" \
  '{revision:$revision, snapshotBytes:$bytes, restoredIdentical:true, coldMatchesWarm:$matched}' >> "$report"
printf '\nSnapshot %s bytes. Restored files match. Cold and warm installs identical: %s. No network transfer included.\n' "$size" "$matched" >&3
