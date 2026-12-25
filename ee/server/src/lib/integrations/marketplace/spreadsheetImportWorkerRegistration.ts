import { registerEnterpriseMarketplaceSpreadsheetApplier } from '@alga-psa/jobs/lib/migrations/apply/enterpriseMarketplaceSpreadsheetBridge';
import { applyMarketplaceSpreadsheetImport } from './spreadsheetImportService';

/**
 * Worker- and server-safe registration of the Enterprise marketplace
 * spreadsheet applier so `MigrationDomainApplier` can persist wholesale cost
 * observations without statically importing `ee/server/src` into `@alga-psa/jobs`.
 */
export function registerMarketplaceSpreadsheetWorkerApplier(): void {
  registerEnterpriseMarketplaceSpreadsheetApplier((trx, tenant, actorUserId, config, options) =>
    applyMarketplaceSpreadsheetImport(trx, tenant, actorUserId, config, options)
  );
}

registerMarketplaceSpreadsheetWorkerApplier();
