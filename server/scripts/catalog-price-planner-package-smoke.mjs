import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoDir = path.resolve(serverDir, '..');
const outputDir = path.join(serverDir, 'node_modules/.cache/pricebooks');
const outputFile = path.join(outputDir, 'catalogPricePlan.packaged.mjs');
await mkdir(outputDir, { recursive: true });

await build({
  absWorkingDir: repoDir,
  entryPoints: ['server/src/lib/migrations/catalogPricePlan.ts'],
  outfile: outputFile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  external: [
    '@alga-psa/billing',
    '@alga-psa/core',
    '@alga-psa/db',
    'knex',
    'zod',
    'uuid',
  ],
});

const planner = await import(`${pathToFileURL(outputFile).href}?built=${Date.now()}`);
assert.equal(typeof planner.planCatalogPrices, 'function');

const { resolveCatalogItemKey } = await import('@alga-psa/billing/lib/catalog/catalogPricePlannerRuntime');
const item = {
  serviceId: 'packaged-sku-item',
  itemKind: 'product',
  name: 'Packaged planner fixture',
  sku: 'NV-PACKAGED-1',
  serviceTypeId: null,
  serviceTypeName: null,
  billingMethod: 'fixed',
  isActive: true,
};
const resolution = resolveCatalogItemKey(
  { itemKind: 'product', sku: ' NV-PACKAGED-1 ' },
  {
    byId: new Map([[item.serviceId, item]]),
    productsBySku: new Map([['NV-PACKAGED-1', [item]]]),
    servicesBySku: new Map(),
    servicesByName: new Map(),
  },
  { allowCreate: false },
);
assert.equal(resolution.outcome, 'matched');
assert.equal(resolution.item.serviceId, item.serviceId);
console.log('Packaged price planner loads and resolves a product by normalized SKU.');
