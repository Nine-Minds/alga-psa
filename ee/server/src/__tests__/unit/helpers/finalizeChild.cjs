/**
 * Runs the real finalize action on one staged object in its own process, so a
 * decompression regression exhausts this process and not the test worker.
 * Usage: node --import tsx finalizeChild.cjs <bundle file> <params json>
 * Auth, storage, database and registry imports resolve to the stubs below.
 */
const fs = require('node:fs');
const path = require('node:path');
const { registerHooks } = require('node:module');
const { Readable } = require('node:stream');
const { pathToFileURL } = require('node:url');

const STUBBED = /(@alga-psa\/auth|s3-bundle-store|storage\/s3-client|lib\/db\/index|@alga-psa\/db\/admin|extensions\/registry-v2(-repo-knex)?|@alga-psa\/storage\/ingest\/\w+)$/;

if (process.argv[1] === __filename) {
  const [bundleFile, params] = process.argv.slice(2);
  const calls = [];
  const bytes = fs.readFileSync(bundleFile);
  global.__finalizeStubs = {
    withAuth: (action) => (...args) =>
      action({ user_id: 'u1', user_type: 'internal' }, { tenant: JSON.parse(params).key.split('/')[1] }, ...args),
    hasPermission: async () => true,
    createS3BundleStore: () => ({
      headObject: async () => ({ exists: true, contentLength: bytes.length }),
      getObjectStream: async () => ({
        contentLength: bytes.length,
        stream: Readable.from((function* () {
          for (let i = 0; i < bytes.length; i += 65536) yield bytes.subarray(i, i + 65536);
        })()),
      }),
      putObject: async () => { calls.push('putObject'); },
    }),
    getS3Client: () => ({
      send: async () => { calls.push('copy'); },
      middlewareStack: { addRelativeTo() {}, remove() {} },
    }),
    getBundleBucket: () => 'bucket',
    createTenantKnex: async () => ({ knex: {} }),
    getAdminConnection: async () => ({}),
    ensureRegistryV2KnexRepo: async () => {},
    ExtensionEntryRefusedError: class extends Error {},
    isDuplicateExtensionVersionError: () => false,
    upsertVersionFromManifest: async () => {
      calls.push('upsert');
      return { extension: { id: 'ext-1', name: 'fixture-ext' }, version: { id: 'ver-1', version: '1.0.0' } };
    },
    effectiveBufferedCap: (cap) => cap,
    serverActionFileLimitBytes: () => undefined,
    UploadSizeLimitError: class extends Error {},
  };

  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (STUBBED.test(specifier)) return { url: pathToFileURL(__filename).href, shortCircuit: true };
      return nextResolve(specifier, context);
    },
  });
  module.exports = global.__finalizeStubs;
  console.log = console.info = () => {};

  const { extFinalizeUpload } = require(path.resolve(__dirname, '../../../lib/actions/extBundleActions.ts'));
  extFinalizeUpload({ ...JSON.parse(params), responseMode: 'result' }).then((response) => {
    const peakRssMb = Math.round(process.resourceUsage().maxRSS / 1024);
    process.stdout.write(JSON.stringify({ response, calls, peakRssMb }), () => process.exit(0));
  });
} else {
  module.exports = global.__finalizeStubs;
}
