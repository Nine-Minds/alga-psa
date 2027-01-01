import logger from '@alga-psa/core/logger';
import { runWithTenant } from 'server/src/lib/db';
import { getConnection } from 'server/src/lib/db/db';
import { isEnterpriseEdition } from '../../features';
import { loadEnterpriseServiceRequestProviderRegistrations } from '../../service-requests/providers/enterpriseEntry';
import { registerServiceRequestProviders } from '../../service-requests/providers/registry';
import { recoverPendingServiceRequestSubmissions } from '../../service-requests/submissionRecovery';
import type { BaseJobData } from '../interfaces';

/**
 * A job can run before initializeApp has registered the Enterprise providers,
 * and a sweep without them would fail their requests as "not registered".
 */
async function ensureEditionProviders(): Promise<void> {
  if (!isEnterpriseEdition()) return;
  const registrations = await loadEnterpriseServiceRequestProviderRegistrations();
  if (!registrations) {
    throw new Error('Enterprise service request providers are unavailable; recovery skipped');
  }
  registerServiceRequestProviders(registrations);
}

/** One scheduled tick for a tenant: finish or fail its abandoned service requests. */
export async function serviceRequestRecoveryHandler({ tenantId }: BaseJobData): Promise<void> {
  await ensureEditionProviders();
  const knex = await getConnection(tenantId);
  const result = await runWithTenant(tenantId, () =>
    recoverPendingServiceRequestSubmissions({ knex, tenant: tenantId })
  );
  if (result.retried || result.completed || result.abandoned || result.errors) {
    logger.info('[serviceRequestRecovery] Run finished', { tenantId, ...result });
  }
}
