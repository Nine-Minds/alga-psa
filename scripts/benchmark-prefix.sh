#!/usr/bin/env bash
# Two phases in the same disposable hosted job. No tags and no registry writes.
set -euo pipefail
[[ "$GITHUB_ACTIONS" == true && "$GITHUB_EVENT_NAME" == workflow_dispatch ]]
[[ "$GITHUB_WORKFLOW" == 'CI build experiments' && "$(git rev-parse HEAD)" == "$GITHUB_SHA" ]]
case "$EDITION_NAME" in
  community) recipe=Dockerfile ;;
  enterprise) recipe=ee/server/Dockerfile ;;
  *) exit 2 ;;
esac
dir="$RUNNER_TEMP/compiler-$EDITION_NAME"
builder="trial-$GITHUB_RUN_ID-$EDITION_NAME"
export_local() {
  timeout --kill-after=15s 5m docker buildx build --builder "$builder" --file "$recipe" \
    --platform linux/amd64 --target runtime-dependencies --provenance=false \
    --metadata-file "$dir/$1.json" --output type=image,push=false,compression=gzip,compression-level=1 .
}
build=node_modules/next/dist/build
plugin=$build/webpack/plugins/next-trace-entrypoints-plugin.js
collector=$build/collect-build-traces.js
verify() {
  sha256sum -c <<CHECK
$1  $plugin
$2  $collector
e436d398b2263fb87a2d8ee3d9dab8db2544c684ba9bc1c0d4ab4e67acbab207  node_modules/next/dist/compiled/@vercel/nft/index.js
1a8627c55931e3486fc71af9cf2d7de1f0ccf34d6011607fe05ed5404f3b77b9  node_modules/next/dist/compiled/webpack/bundle5.js
703b238e7059508ee0a952c5de4242e02affcae8ab2a14b2bbb04c2398779a2d  $build/index.js
CHECK
}
verify_trial() {
  verify aff6238ebf0fe79087b5ed76d33e0b84b48706e5e072fe964e30d59631fd1a4c 499c7b2606f88c10a18465460d2d6f96dfab572d3116daa48e04284f3cf2a87e
}
case "$1" in
 start)
  docker buildx create --driver docker-container --name "$builder" --bootstrap
  verify 5c66b8c1b0046fd4dac2ce5580776c1c62c3579a0cb73780a7eeef9ce87640f9 bb009f03e0137f8aa3c27066b977b905003f686bad309220d78058d77ff9e5ae
  git apply --check scripts/benchmark-combined.patch
  git apply scripts/benchmark-combined.patch
  verify_trial
  test ! -e server/.next
  unset NEXT_CPU_PROF
  node scripts/benchmark-prefix.mjs start
  export_local metadata
  node scripts/benchmark-prefix.mjs prefix
  ;;
 finish)
  node scripts/benchmark-prefix.mjs join || { tail -30 "$dir/build.log"; exit 1; }
  verify_trial
  grep '^==' "$dir/build.log"
  export_local repeat
  docker buildx rm "$builder"
  node --input-type=module <<'JS'
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { inspectBuild } from './scripts/lib/compiler-benchmark.mjs';
const {RUNNER_TEMP:temp,EDITION_NAME:edition,GITHUB_RUN_ATTEMPT:attempt,GITHUB_SHA:revision,GITHUB_RUN_ID:run}=process.env;
const dir=join(temp,'compiler-'+edition);
const load=name=>JSON.parse(readFileSync(join(dir,name+'.json')));
const ready=load('prefix'),exit=load('complete'),repeat=load('repeat');
for(const x of [ready,exit])assert.deepEqual(x.id,{edition,run,revision,attempt});
assert(ready.start===exit.start&&ready.finished>ready.start&&ready.finished<exit.end);
assert.equal(ready.manifest,repeat['containerimage.digest']);
assert.equal(ready.config,repeat['containerimage.config.digest']);
const dist='server/.next';
const {routeCount,routeDigest}=inspectBuild(dist,'benchmark-marker-absent');
const traces=readdirSync(dist,{recursive:true}).filter(name=>name.endsWith('.nft.json')).sort();
assert(routeCount>0&&traces.length>=routeCount+2);
let references=0;
const digest=createHash('sha256');
for(const path of traces){
  const raw=readFileSync(join(dist,path));
  const {files}=JSON.parse(raw);
  assert(Array.isArray(files)&&files.every(f=>typeof f==='string'));
  references+=files.length;
  digest.update(JSON.stringify([path,createHash('sha256').update(raw).digest('hex')]));
}
writeFileSync(join(dir,'result.json'),JSON.stringify({ready,end:exit.end,routeCount,routeDigest,
  traces:traces.length,references,manifest:digest.digest('hex')}),{flag:'wx'});
JS
  ;;
 *) exit 2 ;;
esac
