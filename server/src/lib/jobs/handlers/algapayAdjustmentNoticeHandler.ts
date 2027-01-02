import type { TenantSelector } from '@alga-psa/jobs/fanout';
import {
  ALGAPAY_ADJUSTMENT_NOTICE_DELIVERIES, ALGAPAY_ADJUSTMENT_NOTICES,
} from '@alga-psa/billing/services/algapay/adjustmentNoticeIntents';
import { getConnection } from '@alga-psa/db';
import { runAlgaPayAdjustmentNotices } from '../../notifications/algapayAdjustmentNotices';

export async function deliverAlgaPayAdjustmentNotices(tenantId: string) {
  await runAlgaPayAdjustmentNotices(await getConnection(tenantId), tenantId);
}

// Not gated on the flag: the run itself records what an off flag withholds.
export const tenantsWithAlgaPayAdjustmentNotices: TenantSelector = db =>
  db.unscoped<{ tenant: string }>(ALGAPAY_ADJUSTMENT_NOTICES, 'fanout for unplanned AlgaPay refund notices')
    .where('status', 'pending')
    .distinct('tenant')
    .union(db.unscoped<{ tenant: string }>(ALGAPAY_ADJUSTMENT_NOTICE_DELIVERIES, 'fanout for due AlgaPay refund notices')
      .whereIn('status', ['pending', 'processing'])
      .andWhere('available_at', '<=', new Date())
      .distinct('tenant'));
