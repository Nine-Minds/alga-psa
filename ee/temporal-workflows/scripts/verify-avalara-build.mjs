#!/usr/bin/env node
// This worker maps `@enterprise` to ee/server/src, so billing's tax provider
// bridge loads Avalara here. Fail the build, not a tenant's tax calculation,
// when the provider stops loading in plain Node.
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyRuntimeGraph } from './lib-runtime-graph.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
await verifyRuntimeGraph({
  distDir: resolve(root, 'dist'),
  entries: {
    'ee/packages/avalara/src/lib/taxProvider/index.js': ['createAvalaraTaxProviderDefinition'],
  },
  label: 'avalara',
});
