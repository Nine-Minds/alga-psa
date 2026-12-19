import type { Knex } from 'knex';
import type { MarketplaceSpreadsheetMigrationConfiguration } from '../types';

export type EnterpriseMarketplaceSpreadsheetApplier = (
  trx: Knex.Transaction,
  tenant: string,
  actorUserId: string,
  config: MarketplaceSpreadsheetMigrationConfiguration,
  options?: { publishCatalogSellPrices?: boolean }
) => Promise<unknown>;

const APPLIER_KEY = Symbol.for('alga.jobs.enterpriseMarketplaceSpreadsheetApplier');

function isEnterpriseBuild(): boolean {
  const edition = (process.env.EDITION ?? process.env.NEXT_PUBLIC_EDITION ?? '')
    .trim()
    .toLowerCase();
  return edition === 'ee' || edition === 'enterprise';
}

/**
 * Registers the Enterprise marketplace spreadsheet applier for the current
 * process (stored on a global symbol so bundled workers and Next.js share the
 * registration without pulling `ee/server/src` into the plain-Node migration
 * runtime graph).
 */
export function registerEnterpriseMarketplaceSpreadsheetApplier(
  applier: EnterpriseMarketplaceSpreadsheetApplier | undefined
): void {
  const store = globalThis as Record<PropertyKey, unknown>;
  if (applier) {
    store[APPLIER_KEY] = applier;
  } else {
    delete store[APPLIER_KEY];
  }
}

export function getEnterpriseMarketplaceSpreadsheetApplier():
  | EnterpriseMarketplaceSpreadsheetApplier
  | undefined {
  return (globalThis as Record<PropertyKey, unknown>)[APPLIER_KEY] as
    | EnterpriseMarketplaceSpreadsheetApplier
    | undefined;
}

/**
 * CE-safe bridge for applying marketplace wholesale spreadsheet rows inside
 * `MigrationDomainApplier.finalizePriceBook`. Completely inert in CE builds
 * and whenever `marketplaceSpreadsheet` is absent.
 */
export async function applyEnterpriseMarketplaceSpreadsheetRows(
  trx: Knex.Transaction,
  tenant: string,
  actorUserId: string,
  config: MarketplaceSpreadsheetMigrationConfiguration | null | undefined
): Promise<void> {
  if (!config || config.rows.length === 0) return;
  if (!isEnterpriseBuild()) return;

  const applier = getEnterpriseMarketplaceSpreadsheetApplier();
  if (typeof applier !== 'function') {
    throw new Error(
      'Enterprise marketplace spreadsheet applier is not registered in this worker runtime.'
    );
  }
  // Catalog sell prices are already published by `publishStagedPriceBookRates`;
  // here we ingest only the wholesale supplier offer & cost observations.
  await applier(trx, tenant, actorUserId, config, {
    publishCatalogSellPrices: false,
  });
}
