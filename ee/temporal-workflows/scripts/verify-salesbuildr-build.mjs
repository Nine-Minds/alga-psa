#!/usr/bin/env node
// `salesbuildr-sync` runs natively in this worker. Fail the build, not a
// tenant's sync, when its package stops loading in plain Node.
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyRuntimeGraph } from './lib-runtime-graph.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
await verifyRuntimeGraph({
  distDir: resolve(root, 'dist'),
  entries: {
    'ee/packages/salesbuildr/src/lib/job.js': ['runSalesbuildrSyncJob'],
    'ee/packages/salesbuildr/src/lib/sync.js': ['SalesbuildrSyncRun'],
    'ee/packages/salesbuildr/src/lib/client.js': ['SalesbuildrClient', 'pinnedTransport'],
    'ee/packages/salesbuildr/src/lib/incoming.js': ['SalesbuildrIncoming'],
    'ee/packages/salesbuildr/src/lib/opportunitySync.js': ['SalesbuildrOpportunitySync'],
    'ee/packages/salesbuildr/src/lib/orderReport.js': ['reportOrders'],
  },
  label: 'salesbuildr',
});
