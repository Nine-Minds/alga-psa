#!/usr/bin/env bash
set -euo pipefail
[[ "$GITHUB_ACTIONS" == true && "$GITHUB_EVENT_NAME" == workflow_dispatch ]]
[[ "$GITHUB_WORKFLOW" == 'CI build experiments' && "$(git rev-parse HEAD)" == "$GITHUB_SHA" ]]
[[ "$EDITION_NAME" == community || "$EDITION_NAME" == enterprise ]]
build=node_modules/next/dist/build
plugin=$build/webpack/plugins/next-trace-entrypoints-plugin.js
collector=$build/collect-build-traces.js
sha256sum -c <<CHECK
5c66b8c1b0046fd4dac2ce5580776c1c62c3579a0cb73780a7eeef9ce87640f9  $build/webpack/plugins/stock-entries.js
bb009f03e0137f8aa3c27066b977b905003f686bad309220d78058d77ff9e5ae  $build/stock-collector.js
aff6238ebf0fe79087b5ed76d33e0b84b48706e5e072fe964e30d59631fd1a4c  $plugin
499c7b2606f88c10a18465460d2d6f96dfab572d3116daa48e04284f3cf2a87e  $collector
e436d398b2263fb87a2d8ee3d9dab8db2544c684ba9bc1c0d4ab4e67acbab207  node_modules/next/dist/compiled/@vercel/nft/index.js
1a8627c55931e3486fc71af9cf2d7de1f0ccf34d6011607fe05ed5404f3b77b9  node_modules/next/dist/compiled/webpack/bundle5.js
CHECK
if [[ "$1" == verify ]]; then exit 0; fi
[[ "$1" == setup ]]
echo "703b238e7059508ee0a952c5de4242e02affcae8ab2a14b2bbb04c2398779a2d  $build/index.js" | sha256sum -c -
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
