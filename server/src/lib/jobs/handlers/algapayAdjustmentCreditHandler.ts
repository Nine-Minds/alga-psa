import { ALGAPAY_ADJUSTMENT_TABLES, getConnection } from '@alga-psa/db';
import type { TenantSelector } from '@alga-psa/jobs/fanout';
import { runAdjustmentCreditWorker } from '@alga-psa/billing/services/algapay';

export async function fulfillAlgaPayAdjustmentCredit(tenantId: string) {
  await runAdjustmentCreditWorker(await getConnection(tenantId), tenantId);
}

// Accepted local work continues even if payment admission closes or the
// tenant's refund route becomes unavailable.
export const tenantsWithAlgaPayAdjustmentCredit: TenantSelector = db =>
  db.unscoped<{ tenant: string }>(ALGAPAY_ADJUSTMENT_TABLES.attempts, 'fanout for accepted AlgaPay credit work')
    .whereNull('command_id').whereIn('state', ['reserved', 'processing'])
    .andWhere(query => query.whereNull('lease_expires_at').orWhere('lease_expires_at', '<=', new Date()))
    .distinct('tenant');
