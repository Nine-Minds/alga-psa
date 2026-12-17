import { createTenantKnex, type TenantDb } from '@alga-psa/db';
import { CSV_IMPORT_MAINTENANCE_FILTER, maintainCsvImportRuns } from '@alga-psa/shared/lib/csvImport/runStore';

export const CSV_IMPORT_MAINTENANCE_JOB = 'csv-import-maintenance';

/** Only tenants with an unfinished or expired import, so the hourly run opens no connection for the rest. */
export const tenantsWithCsvImportWork = (db: TenantDb): PromiseLike<Array<{ tenant: string }>> => db
  .unscoped<{ tenant: string }>('csv_import_runs', 'maintenance fanout narrows CSV import upkeep to tenants with lost or expired imports')
  .whereRaw(CSV_IMPORT_MAINTENANCE_FILTER)
  .distinct('tenant');

/** Puts lost imports back in the queue and deletes what is past its retention. */
export async function csvImportMaintenanceHandler({ tenantId }: { tenantId: string }): Promise<void> {
  const { knex } = await createTenantKnex(tenantId);
  await maintainCsvImportRuns(knex, tenantId);
}
