#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { dirname, resolve, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const entries = {
  'packages/jobs/src/lib/handlers/migrationPrepareHandler.js': ['handleMigrationPrepareJob'],
  'packages/jobs/src/lib/handlers/migrationPullHandler.js': ['handleMigrationPullJob'],
  'packages/jobs/src/lib/handlers/migrationApplyHandler.js': ['handleMigrationApplyJob'],
  'packages/jobs/src/lib/handlers/tenantExportHandler.js': ['handleTenantExportJob'],
  'packages/co-managed/src/attachmentExport.js': ['listWorkspaceConversationDocumentsForExport', 'openAttachmentStream'],
  'packages/jobs/src/lib/migrations/recordsImport/apply.js': ['applyRecordsImport'],
  'packages/jobs/src/lib/migrations/recordsImport/registry.js': ['recordsImportDefinition'],
  'packages/jobs/src/lib/migrations/catalogPricePlan.js': ['planCatalogPrices'],
  'packages/jobs/src/lib/migrations/priceBookJobIdentity.js': ['configurationForPriceBookJob'],
  'packages/jobs/src/lib/migrations/MigrationReportService.js': ['MigrationReportService'],
  'packages/jobs/src/lib/migrations/apply/entityAppliers.js': ['ServiceMigrationApplier', 'CatalogPriceMigrationApplier'],
};

// Check the emitted graph, including transitive dependencies and dynamic imports.
// Type-only source imports are erased here, just as they are in production.
const seen = new Set();
function inspect(file) {
  if (seen.has(file)) return;
  seen.add(file);
  const source = readFileSync(file, 'utf8');
  if (/^\s*['"]use server['"]/m.test(source)) throw new Error(`Server action in migration runtime: ${file}`);
  if (/(?:^|\/)server\/src\//.test(relative(resolve(root, 'dist'), file))) {
    throw new Error(`Server source in migration runtime: ${file}`);
  }
  for (const match of source.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)(['"])([^'"\n]+)\1/g)) {
    const specifier = match[2];
    if (/^(?:next(?:\/|$)|server-only$)/.test(specifier)) {
      throw new Error(`Next dependency in migration runtime: ${file} -> ${specifier}`);
    }
    if (specifier.startsWith('.') && /\.[cm]?js$/.test(specifier)) inspect(resolve(dirname(file), specifier));
  }
}
for (const [entry, exports] of Object.entries(entries)) {
  const file = resolve(root, 'dist', entry);
  inspect(file);
  const module = await import(pathToFileURL(file).href);
  for (const name of exports) {
    if (typeof module[name] !== 'function') throw new Error(`${entry} is missing ${name}`);
  }
  console.log(`Plain Node migration import passed: ${entry}`);
}
console.log(`Migration runtime graph passed: ${seen.size} emitted modules; no Next/server actions.`);
