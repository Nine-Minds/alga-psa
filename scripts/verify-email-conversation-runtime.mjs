// Run after the worker builds. Load exactly the boot module the process calls,
// without starting its queues, health endpoint or Temporal connection.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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

// The mail processes also register the reply acknowledgment check; Temporal reads no inbound mail.
const deciderName = 'alga-psa.inbound-email.reply-acknowledgement-decider';
if (runtime.startsWith('standalone')) {
  // Load it as `npm run unified-inbound-email-consumer` does: `tsImport` applies no path aliases under ee/.
  const probe = `const boot = await import('./src/bin/inboundReplyAckBoot.ts');
    await boot.registerInboundReplyAckAtBoot();
    process.stdout.write('decider:' + typeof globalThis[Symbol.for('${deciderName}')]?.decide);
    process.exit(0);`;
  const output = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', probe], {
    cwd: fileURLToPath(new URL('../server/', import.meta.url)),
    env: { ...process.env, TSX_TSCONFIG_PATH: 'tsconfig.json' },
    encoding: 'utf8',
  });
  assert.match(output, community ? /decider:undefined/ : /decider:function/);
} else if (runtime !== 'temporal') {
  const deciderKey = Symbol.for(deciderName);
  const ackEntry = 'services/email-service/src/inboundReplyAckBoot.js';
  assert.equal(globalThis[deciderKey], undefined);
  let ackBoot;
  if (community) {
    const source = await readFile(new URL(ackEntry, dist));
    ackBoot = await import(`data:text/javascript;base64,${source.toString('base64')}`);
  } else {
    ackBoot = await import(new URL(ackEntry, dist));
  }
  await ackBoot.registerInboundReplyAckAtBoot();
  if (community) {
    assert.equal(globalThis[deciderKey], undefined);
  } else {
    assert.equal(typeof globalThis[deciderKey]?.decide, 'function');
    // Not a cue-word reply, so this runs the emitted decider without a database or provider.
    const result = await globalThis[deciderKey].decide({
      tenantId: 'verify', boardId: 'verify', ticketId: 'verify', text: 'A new problem started today.',
    });
    assert.equal(result.reason, 'message_not_candidate');
  }
}
if (runtime !== 'temporal') console.log(`Inbound reply acknowledgment boot verified in plain Node (${runtime})`);
