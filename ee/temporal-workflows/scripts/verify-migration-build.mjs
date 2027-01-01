#!/usr/bin/env node
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyRuntimeGraph } from './lib-runtime-graph.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const entries = {
  'packages/jobs/src/lib/handlers/migrationPrepareHandler.js': ['handleMigrationPrepareJob'],
  'packages/jobs/src/lib/handlers/migrationPullHandler.js': ['handleMigrationPullJob'],
  'packages/jobs/src/lib/handlers/migrationApplyHandler.js': ['handleMigrationApplyJob'],
  'packages/jobs/src/lib/handlers/tenantExportHandler.js': ['handleTenantExportJob'],
  'ee/temporal-workflows/src/activities/tenant-export-invoice-pdfs.js': ['registerForwardedInvoicePdfExport'],
  'packages/co-managed/src/attachmentExport.js': ['listWorkspaceConversationDocumentsForExport', 'openAttachmentStream'],
  'packages/conversations/src/files/exportSource.js': ['listPublishedConversationFilesForExport', 'openConversationFileStream'],
  'packages/jobs/src/lib/migrations/recordsImport/apply.js': ['applyRecordsImport'],
  'packages/jobs/src/lib/migrations/recordsImport/registry.js': ['recordsImportDefinition'],
  'packages/jobs/src/lib/migrations/recordsExport/run.js': ['runRecordsExport'],
  'packages/jobs/src/lib/migrations/recordsExport/registry.js': ['recordsExportDefinition'],
  'packages/jobs/src/lib/migrations/catalogPricePlan.js': ['planCatalogPrices'],
  'packages/jobs/src/lib/migrations/priceBookJobIdentity.js': ['configurationForPriceBookJob'],
  'packages/jobs/src/lib/migrations/MigrationReportService.js': ['MigrationReportService'],
  'packages/jobs/src/lib/migrations/apply/entityAppliers.js': ['ServiceMigrationApplier', 'CatalogPriceMigrationApplier'],
};

await verifyRuntimeGraph({ distDir: resolve(root, 'dist'), entries, label: 'migration' });
