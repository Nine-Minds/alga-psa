#!/usr/bin/env bash
set -euo pipefail
[[ "$GITHUB_ACTIONS" == true && "$GITHUB_EVENT_NAME" == workflow_dispatch ]]
[[ "$GITHUB_WORKFLOW" == 'CI build experiments' && "$(git rev-parse HEAD)" == "$GITHUB_SHA" ]]
[[ "$EDITION_NAME" == community || "$EDITION_NAME" == enterprise ]]
export NFT_DIAGNOSTICS="$RUNNER_TEMP/measurements" NFT_COMPARISON="$PWD/scripts/benchmark-nft.cjs"
mkdir "$NFT_DIAGNOSTICS"
npm install --include=optional --prefer-offline
echo "e436d398b2263fb87a2d8ee3d9dab8db2544c684ba9bc1c0d4ab4e67acbab207  node_modules/next/dist/compiled/@vercel/nft/index.js" | sha256sum -c -
collector=node_modules/next/dist/build/collect-build-traces.js
python3 scripts/benchmark-nft.py "$collector"
node --check "$collector"
scripts/build-production-server.sh "$EDITION_NAME" > "$RUNNER_TEMP/build.log" 2>&1 || {
  tail -35 "$RUNNER_TEMP/build.log"
  exit 1
}
grep '^==' "$RUNNER_TEMP/build.log"
node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import compare from './scripts/benchmark-nft.cjs';
import {inspectBuild} from './scripts/lib/compiler-benchmark.mjs';
const dist='server/.next',dir=process.env.NFT_DIAGNOSTICS;
const data=JSON.parse(readFileSync(dir+'/comparison.json'));
const {routeCount,routeDigest}=inspectBuild(dist,'nft-benchmark-marker-absent');
assert(routeCount>0 && data.stats.stock.traces>=routeCount+2);
const manifest=compare.verify(dist,data);
writeFileSync(dir+'/verified.json',JSON.stringify({revision:data.revision,edition:data.edition,routeCount,routeDigest,manifest}),{flag:'wx'});
console.log(data);
JS
