#!/usr/bin/env node
// Load only the queue factories emitted in the instrumentation and app graphs.
// Their dependencies are stubbed, so neither app startup nor Redis is required.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

function factories(files) {
  return files.flatMap(file => {
    const chunk = require(file);
    return Array.isArray(chunk)
      ? chunk.flatMap((value, index) => typeof value === 'function'
        ? [{ id: chunk[index - 1], factory: value, file }]
        : [])
      : [];
  });
}

function queueUsedBy(caller, graph) {
  assert.ok(caller, 'The expected caller was not emitted');
  const imports = new Set(Array.from(caller.factory.toString().matchAll(/\.i\((\d+)\)/g), match => Number(match[1])));
  const entry = graph.find(module =>
    imports.has(module.id) && module.factory.toString().includes('reserved email transition'),
  );
  assert.ok(entry, `Missing queue import in ${caller.file}`);
  return entry;
}

async function instantiate({ factory }) {
  let exported;
  await factory({
    i: () => ({ default: { info() {}, warn() {}, error() {} } }),
    a: initialize => initialize(dependencies => dependencies, error => { if (error) throw error; }),
    s: exports => { exported = exports.find(value => typeof value?.getInstance === 'function'); },
  });
  assert.ok(exported, 'The compiled module did not export a queue');
  return exported.getInstance();
}

async function main() {
  assert.ok(process.argv[2], 'Usage: node scripts/guard-pdf-delivery-queue-next-build.cjs <next-dist-dir>');
  const serverDir = path.resolve(process.argv[2], 'server');
  const chunks = path.join(serverDir, 'chunks');
  const files = fs.readdirSync(chunks)
    .filter(name => /^(?:_|packages_).*\.js$/.test(name))
    .map(name => path.join(chunks, name));
  const billing = fs.readFileSync(path.join(serverDir, 'app/msp/billing/page.js'), 'utf8');
  const ssrFiles = Array.from(billing.matchAll(/R\.c\("server\/([^"]+\.js)"\)/g),
    match => path.join(serverDir, match[1]));
  const startupGraph = factories(files);
  const actionGraph = factories(ssrFiles);
  const startupModule = queueUsedBy(startupGraph.find(module =>
    module.factory.toString().includes('Delayed email queue initialized')), startupGraph);
  const actionModule = queueUsedBy(actionGraph.find(module =>
    module.factory.toString().includes('PDF delivery journal unavailable before dispatch')), actionGraph);

  const startup = await instantiate(startupModule);
  const action = await instantiate(actionModule);
  let commands = 0;
  await startup.initialize(async () => ({ eval: async () => { commands++; return 1; } }), async () => {});
  try {
    assert.ok(action.isReady(), 'The billing action cannot access the initialized journal');
    const claim = await action.beginImmediatePdfDelivery({
      tenant: 'compiled-bundle-test', attemptId: 'fixture', generationKey: 'fixture',
    });
    assert.equal(typeof claim.retain, 'function', 'The billing action could not claim a delivery');
    assert.ok(commands > 0, 'The claim did not reach the initialized Redis client');
    console.log('The compiled billing action used the journal initialized by instrumentation.');
  } finally {
    await startup.shutdown();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
