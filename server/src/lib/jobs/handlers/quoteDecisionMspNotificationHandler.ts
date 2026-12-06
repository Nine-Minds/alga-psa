import logger from '@alga-psa/core/logger';
import {
  notifyMspOfQuoteDecision,
  QUOTE_DECISION_MSP_NOTIFICATION_JOB,
  type QuoteDecisionMspNotificationJobData,
} from '@alga-psa/billing/services';

export { QUOTE_DECISION_MSP_NOTIFICATION_JOB };
export type { QuoteDecisionMspNotificationJobData };

/**
 * Delivers the MSP "quote accepted/rejected" notification for a committed
 * decision. `notifyMspOfQuoteDecision` isolates every channel and recipient and
 * never throws, so a job failure is only logged/retried and is never surfaced to
 * the client's accept/reject request.
 */
export async function quoteDecisionMspNotificationHandler(
  data: QuoteDecisionMspNotificationJobData,
): Promise<void> {
  const tenantId = data?.tenantId;
  const quoteId = data?.quoteId;
  const decisionId = data?.decisionId;
  if (!tenantId || !quoteId || !decisionId) {
    logger.warn('[QuoteDecisionMspNotificationJob] Missing tenantId, quoteId or decisionId', {
      tenantId,
      quoteId,
      decisionId,
    });
    return;
  }

  await notifyMspOfQuoteDecision({ tenant: tenantId, quoteId, decisionId });
}
