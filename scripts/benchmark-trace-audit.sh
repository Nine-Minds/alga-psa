#!/usr/bin/env bash
set -euo pipefail
[[ "$GITHUB_ACTIONS" == true && "$GITHUB_EVENT_NAME" == workflow_dispatch ]]
[[ "$GITHUB_WORKFLOW" == 'CI build experiments' && "$(git rev-parse HEAD)" == "$GITHUB_SHA" ]]
[[ "$EDITION_NAME" == community || "$EDITION_NAME" == enterprise ]]
export TRACE_AUDIT="$RUNNER_TEMP/measurements" TRACE_BOUNDARY="$PWD/scripts/benchmark-boundary.cjs"
mkdir "$TRACE_AUDIT"
npm install --include=optional --prefer-offline
build=node_modules/next/dist/build
plugin=$build/webpack/plugins/next-trace-entrypoints-plugin.js
collector=$build/collect-build-traces.js
pins() {
  sha256sum -c <<CHECK
5c66b8c1b0046fd4dac2ce5580776c1c62c3579a0cb73780a7eeef9ce87640f9  $plugin
bb009f03e0137f8aa3c27066b977b905003f686bad309220d78058d77ff9e5ae  $collector
e436d398b2263fb87a2d8ee3d9dab8db2544c684ba9bc1c0d4ab4e67acbab207  node_modules/next/dist/compiled/@vercel/nft/index.js
1a8627c55931e3486fc71af9cf2d7de1f0ccf34d6011607fe05ed5404f3b77b9  node_modules/next/dist/compiled/webpack/bundle5.js
CHECK
}
trials() {
  sha256sum -c <<CHECK
aff6238ebf0fe79087b5ed76d33e0b84b48706e5e072fe964e30d59631fd1a4c  $build/webpack/plugins/trial-entries.js
499c7b2606f88c10a18465460d2d6f96dfab572d3116daa48e04284f3cf2a87e  $build/trial-collector.js
CHECK
}
pins
echo "703b238e7059508ee0a952c5de4242e02affcae8ab2a14b2bbb04c2398779a2d  $build/index.js" | sha256sum -c -
git apply scripts/benchmark-combined.patch
cp "$plugin" "$build/webpack/plugins/trial-entries.js"
cp "$collector" "$build/trial-collector.js"
git apply -R scripts/benchmark-combined.patch
pins
trials
# Keep the pinned stock and candidate implementations intact. Only redirect
# the two callers that supply the live compiler and trace-worker inputs.
node <<'JS'
const assert=require('node:assert/strict');
const fs=require('node:fs');
function change(path,needle,target) {
  const code=fs.readFileSync(path,'utf8');
  assert.equal(code.split(needle).length,2);
  fs.writeFileSync(path,code.replace(needle,()=>target));
}
change('node_modules/next/dist/build/index.js',"require.resolve('./collect-build-traces')","process.env.TRACE_BOUNDARY");
change('server/next.config.mjs','webpack: (config, { isServer, dev }) => {',`webpack: (config, { isServer, dev, nextRuntime }) => {
  if (!dev && nextRuntime === 'nodejs') require(process.env.TRACE_BOUNDARY).install(config.plugins);`);
JS
unset NEXT_CPU_PROF
scripts/build-production-server.sh "$EDITION_NAME" > "$RUNNER_TEMP/build.log" 2>&1 || {
  tail -35 "$RUNNER_TEMP/build.log"
  exit 1
}
pins
trials
node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import boundary from './scripts/benchmark-boundary.cjs';
import {inspectBuild} from './scripts/lib/compiler-benchmark.mjs';
const dist='server/.next',dir=process.env.TRACE_AUDIT;
const [entries,assets,worker]=['entries','assets','worker'].map(part=>{
  const data=JSON.parse(readFileSync(dir+'/'+part+'.json'));
  assert(data.part===part && data.revision===process.env.GITHUB_SHA && data.edition===process.env.EDITION_NAME);
  return data;
});
const {routeCount,routeDigest}=inspectBuild(dist,'benchmark-absent-marker');
const disk=boundary.measure(dist);
assert.deepEqual(disk,worker.reference);
assert.deepEqual(disk,worker.candidate);
for(const v of [entries.x,entries.y]) assert.deepEqual(v.live,v.paired);
assert.equal(entries.x.signature,entries.y.signature);
assert.equal(entries.x.graph,entries.y.graph);
assert.equal(entries.x.live.content,entries.y.live.content);
assert(routeCount>0 && disk.count>=routeCount+2 && disk.files>0 && assets.count>0);
writeFileSync(dir+'/verified.json',JSON.stringify({part:'verified',revision:worker.revision,edition:worker.edition,routeCount,routeDigest,disk}),{flag:'wx'});
JS
