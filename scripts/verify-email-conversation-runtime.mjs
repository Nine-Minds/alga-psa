// Run after the worker builds. Load exactly the boot module the process calls,
// without starting its queues, health endpoint or Temporal connection.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const runtime = process.argv[2];
assert.ok(['email-service', 'temporal', 'community', 'standalone', 'standalone-community'].includes(runtime),
  'Specify email-service, temporal, community, standalone or standalone-community');
const community = runtime.endsWith('community');
process.env.EDITION = community ? 'community' : 'enterprise';
const dist = runtime === 'temporal'
  ? new URL('../ee/temporal-workflows/dist/', import.meta.url)
  : new URL('../services/email-service/dist/', import.meta.url);
const entry = runtime === 'temporal'
  ? 'ee/temporal-workflows/src/conversationInboundBoot.js'
  : 'services/email-service/src/conversationInboundBoot.js';

const matcherKey = Symbol.for('alga-psa.ticket-conversations.inbound-matcher');
const availabilityKey = Symbol.for('alga-psa.email-conversations.matcher-availability');
assert.equal(globalThis[matcherKey], undefined);
let boot;
if (runtime.startsWith('standalone')) {
  const { tsImport } = await import('tsx/esm/api');
  boot = await tsImport('../server/src/bin/conversationInboundBoot.ts', {
    parentURL: import.meta.url,
    tsconfig: fileURLToPath(new URL('../server/tsconfig.json', import.meta.url)),
  });
} else if (community) {
  // Import the exact emitted code with no files next to it. An unconditional
  // or static Enterprise dependency would fail even in a full checkout.
  const source = await readFile(new URL(entry, dist));
  boot = await import(`data:text/javascript;base64,${source.toString('base64')}`);
} else {
  boot = await import(new URL(entry, dist));
}
await boot.registerConversationInboundAtBoot();
if (community) {
  assert.equal(globalThis[matcherKey], undefined);
  assert.equal(globalThis[availabilityKey], undefined);
} else {
  assert.equal(typeof globalThis[matcherKey]?.match, 'function');
  assert.equal(globalThis[matcherKey]?.isTenantEligible, globalThis[availabilityKey]);
}
console.log(`Email conversation boot verified in plain Node (${runtime})`);
