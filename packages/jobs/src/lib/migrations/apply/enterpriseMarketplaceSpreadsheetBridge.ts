import type { Knex } from 'knex';
import type { MarketplaceSpreadsheetMigrationConfiguration } from '../types';

function isEnterpriseBuild(): boolean {
  const edition = (process.env.EDITION ?? process.env.NEXT_PUBLIC_EDITION ?? '')
    .trim()
    .toLowerCase();
  return edition === 'ee' || edition === 'enterprise';
}

/**
 * CE-safe dynamic bridge for applying marketplace wholesale spreadsheet rows
 * inside `MigrationDomainApplier.finalizePriceBook`. Completely inert in CE
 * builds and whenever `marketplaceSpreadsheet` is absent.
 */
export async function applyEnterpriseMarketplaceSpreadsheetRows(
  trx: Knex.Transaction,
  tenant: string,
  actorUserId: string,
  config: MarketplaceSpreadsheetMigrationConfiguration | null | undefined
): Promise<void> {
  if (!config || config.rows.length === 0) return;
  if (!isEnterpriseBuild()) return;

  interface SpreadsheetImportModule {
    applyMarketplaceSpreadsheetImport?: (
      conn: Knex | Knex.Transaction,
      tenantId: string,
      actorId: string,
      cfg: MarketplaceSpreadsheetMigrationConfiguration,
      options?: { publishCatalogSellPrices?: boolean }
    ) => Promise<unknown>;
  }
  let mod: SpreadsheetImportModule | null = null;
  try {
    mod = (await import(
      '@enterprise/lib/integrations/marketplace/spreadsheetImportService'
    )) as unknown as SpreadsheetImportModule;
  } catch {
    return;
  }

  if (typeof mod?.applyMarketplaceSpreadsheetImport !== 'function') return;
  // Catalog sell prices are already published by `publishStagedPriceBookRates`;
  // here we ingest only the wholesale supplier offer & cost observations.
  await mod.applyMarketplaceSpreadsheetImport(trx, tenant, actorUserId, config, {
    publishCatalogSellPrices: false,
  });
}
