#!/usr/bin/env bash
# No remote cache import/export or published images. The buildx container
# belongs only to this job. Never modify the candidate checkout.
set -euo pipefail
if [[ ${GITHUB_ACTIONS:-} != true || ${GITHUB_EVENT_NAME:-} != workflow_dispatch ||
      ${GITHUB_WORKFLOW:-} != 'CI build experiments' || $(git rev-parse HEAD) != "$GITHUB_SHA" ]]; then
  echo 'Expected a disposable benchmark checkout' >&2
  exit 1
fi
work=$(mktemp -d "$RUNNER_TEMP/layer-trial.XXXXXXXX")
mkdir "$work/context"
git archive HEAD | tar -xf - -C "$work/context"
cd "$work/context"
exec 3>>"$GITHUB_STEP_SUMMARY"
echo "### Enterprise runtime dependencies on $GITHUB_SHA" >&3
printf '\n| Trial | Seconds | Same image as control |\n|---|---:|---|\n' >&3
control=''
measure() {
  local label=$1 expected=$2 start=$EPOCHREALTIME
  docker buildx build --file ee/server/Dockerfile --platform linux/amd64 \
    --target runtime-dependencies --provenance=false --progress=plain \
    --metadata-file "$work/$label.json" \
    --output type=image,push=false,compression=gzip,compression-level=1 .
  local end=$EPOCHREALTIME digest same=false
  digest=$(jq -er '."containerimage.digest" | select(test("^sha256:[0-9a-f]{64}$"))' "$work/$label.json")
  if [[ -z $control ]]; then control=$digest; fi
  if [[ $control == "$digest" ]]; then same=true; fi
  jq -cn --arg revision "$GITHUB_SHA" --arg trial "$label" --arg digest "$digest" --argjson same "$same" \
    --argjson start "$start" --argjson end "$end" \
    '{revision:$revision, trial:$trial, seconds:((($end-$start)*1000|round)/1000), digest:$digest, same:$same}' >> "$RUNNER_TEMP/layer-times.jsonl"
  tail -1 "$RUNNER_TEMP/layer-times.jsonl" | jq -r '"| \(.trial) | \(.seconds) | \(.same) |"' >&3
  if [[ $same != "$expected" ]]; then echo "Unexpected layer identity in $label" >&2; exit 1; fi
}

measure cold true
measure repeat true
probe() {
  local name=$1 file=$2 expected=$3
  cp "$file" "$work/original"
  if [[ $name == runtime ]]; then
    # A runtime environment change before npm install must invalidate the stage.
    sed -i '/^WORKDIR \/app$/i ENV ALGA_BUILD_CACHE_PROBE=changed' "$file"
  else
    printf '\n' >> "$file"
  fi
  measure "$name" "$expected"
  mv "$work/original" "$file"
}
probe source server/src/app/api/health/route.ts true
probe package server/package.json false
probe lock package-lock.json false
probe runtime ee/server/Dockerfile false
measure restored true
