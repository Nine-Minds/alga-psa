#!/usr/bin/env node
// Load the queue and processor factories emitted in the instrumentation and app graphs.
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
  const entry = importedModule(caller, graph, 'reserved email transition');
  assert.ok(entry, `Missing queue import in ${caller.file}`);
  return entry;
}

function importedModule(caller, graph, marker) {
  const imports = new Set(Array.from(caller.factory.toString().matchAll(/\.i\((\d+)\)/g), match => Number(match[1])));
  return graph.find(({ id, factory }) => imports.has(id) && factory.toString().includes(marker));
}

async function instantiate({ factory }, selectExport, dependencies = new Map()) {
  let exported;
  await factory({
    i: id => dependencies.get(id) ?? ({ default: { info() {}, warn() {}, error() {} } }),
    a: initialize => initialize(dependencies => dependencies, error => { if (error) throw error; }),
    s: exports => { exported = selectExport(exports); },
  });
  assert.ok(exported, 'The expected compiled export was not found');
  return exported;
}

function loadProcessor(processor) {
  return instantiate(processor, exports => exports[exports.indexOf('StaticTemplateProcessor') + 2]);
}

async function loadQueue(queue, graph) {
  const dependencies = new Map();
  // Older bundles import the class into the queue too. Load it so this guard
  // detects the serialized processor, rather than failing on a missing stub.
  const legacyProcessor = importedModule(queue, graph, '"StaticTemplateProcessor"');
  if (legacyProcessor) {
    dependencies.set(legacyProcessor.id, { StaticTemplateProcessor: await loadProcessor(legacyProcessor) });
  }
  const Queue = await instantiate(queue, exports => exports.find(value => typeof value?.getInstance === 'function'), dependencies);
  return Queue.getInstance();
}

async function invoiceProcessor(graph) {
  const caller = graph.find(({ factory }) => {
    const source = factory.toString();
    return source.includes('sendInvoiceEmailAction') && source.includes('.StaticTemplateProcessor') &&
      source.includes('invoicePdfReservation');
  });
  assert.ok(caller, 'The invoice action and its processor were not emitted');
  const processor = importedModule(caller, graph, '"StaticTemplateProcessor"');
  assert.ok(processor, 'The invoice action processor import was not found');
  return loadProcessor(processor);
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

  const startup = await loadQueue(startupModule, startupGraph);
  const action = await loadQueue(actionModule, actionGraph);
  const Processor = await invoiceProcessor(actionGraph);
  let payload;
  await startup.initialize(async () => ({
    eval: async (_script, { arguments: args }) => { payload = args[2]; return 1; },
  }), async () => {});
  try {
    assert.ok(action.isReady(), 'The billing action cannot access the initialized journal');
    const reservation = {
      tenant: 'compiled-bundle-test',
      invoiceId: 'invoice',
      attemptId: 'attempt',
      generationKey: 'generation',
      documentId: 'document',
      fileId: 'file',
      sha256: 'digest',
      job: { id: 'scheduled-job', invoiceNumber: 'INV-TEST' },
    };
    const claim = await action.beginImmediatePdfDelivery(reservation);
    assert.equal(typeof claim.retain, 'function', 'The billing action could not claim a delivery');
    assert.ok(payload, 'The claim did not reach the initialized Redis client');
    assert.deepEqual(JSON.parse(payload).settlement, reservation);
    payload = undefined;

    const content = { subject: 'Invoice subject', html: '<p>Invoice HTML</p>', text: 'Invoice text' };
    const attachment = Buffer.from('%PDF-fixture');
    await action.enqueue(reservation.tenant, {
      mailClass: 'billing',
      to: [{ email: 'fixture@example.test' }],
      templateProcessor: new Processor(content.subject, content.html, content.text),
      invoicePdfReservation: reservation,
      attachments: [{ filename: 'invoice.pdf', contentType: 'application/pdf', content: attachment }],
    });
    assert.ok(payload, 'Enqueue did not reach the initialized Redis client');
    const { tenantId, params } = JSON.parse(payload);
    assert.equal(tenantId, reservation.tenant);
    assert.ok(!Object.hasOwn(params, 'templateProcessor'), 'Queue serialized the billing processor');
    assert.deepEqual({ subject: params.subject, html: params.html, text: params.text }, content);
    assert.deepEqual(params.invoicePdfReservation, reservation);
    assert.deepEqual(params.attachments, [{
      filename: 'invoice.pdf', contentType: 'application/pdf', content: attachment.toJSON(),
    }]);
    console.log('The compiled action queued rendered invoice content, reservation, and attachment through the initialized journal.');
  } finally {
    await startup.shutdown();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
