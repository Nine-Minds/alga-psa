import logger from '@alga-psa/core/logger';
import { runTaxProviderOperations } from '@alga-psa/billing/lib/tax-provider/operationWorker';
import { runWithTenant } from 'server/src/lib/db';
import { getConnection } from 'server/src/lib/db/db';
import type { BaseJobData } from '../interfaces';

/**
 * One scheduled tick for a tenant: run its due tax provider operations. Runs in
 * the server process, where Enterprise builds can load the providers.
 */
export async function taxProviderOperationsHandler({ tenantId }: BaseJobData): Promise<void> {
  const knex = await getConnection(tenantId);
  const result = await runWithTenant(tenantId, () => runTaxProviderOperations(knex, tenantId));
  if (result.claimed) logger.info('[taxProviderOperations] Run finished', { tenantId, ...result });
}
