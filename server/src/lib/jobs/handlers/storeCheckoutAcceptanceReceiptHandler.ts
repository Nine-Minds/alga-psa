import logger from '@alga-psa/core/logger';
import { storeCheckoutAcceptanceReceipt } from '@alga-psa/billing/services';

export const STORE_CHECKOUT_ACCEPTANCE_RECEIPT_JOB = 'store-checkout-acceptance-receipt';

export interface StoreCheckoutAcceptanceReceiptJobData extends Record<string, unknown> {
  tenantId: string;
  decisionId: string;
}

/** Skips that no retry can fix (nothing to file for this decision). */
const NOT_APPLICABLE = new Set(['not_accepted', 'not_an_asset_checkout', 'decision_not_found']);

/**
 * Stamped receipt for an accepted asset checkout (S33 F036). The service is idempotent (advisory lock plus
 * `source_template_id`), so a run that filed no document throws and the runner retries it.
 */
export async function storeCheckoutAcceptanceReceiptHandler(data: StoreCheckoutAcceptanceReceiptJobData): Promise<void> {
  const { tenantId, decisionId } = data;
  if (!tenantId || !decisionId) {
    logger.warn('[StoreCheckoutAcceptanceReceiptJob] Missing tenantId or decisionId', { tenantId, decisionId });
    return;
  }
  const result = await storeCheckoutAcceptanceReceipt(tenantId, decisionId);
  logger.info('[StoreCheckoutAcceptanceReceiptJob] Result', { tenantId, decisionId, status: result.status });
  if (result.status === 'stored' || result.status === 'exists') return;
  if (result.status === 'skipped' && NOT_APPLICABLE.has(result.reason)) return;
  throw new Error(
    `Acceptance receipt for decision ${decisionId} not filed: ${result.status === 'failed' ? result.error : result.reason}`,
  );
}

/** One job per decision (singleton key), so a repeated enqueue is a no-op. */
export async function enqueueCheckoutAcceptanceReceipt(tenant: string, decisionId: string): Promise<void> {
  // Lazy: the factory registers every handler, this module among them.
  const { getJobRunner } = await import('../JobRunnerFactory');
  const runner = await getJobRunner();
  await runner.scheduleJob<StoreCheckoutAcceptanceReceiptJobData>(
    STORE_CHECKOUT_ACCEPTANCE_RECEIPT_JOB,
    { tenantId: tenant, decisionId },
    { singletonKey: `${STORE_CHECKOUT_ACCEPTANCE_RECEIPT_JOB}:${tenant}:${decisionId}` },
  );
}
