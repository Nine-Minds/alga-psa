/**
 * Background job for the MSP "quote accepted/rejected" notification.
 *
 * The decision seam and the email-link finalization path only enqueue this job
 * after commit, so the client's accept/reject request returns as soon as the
 * durable enqueue succeeds and never waits on SMTP. The handler lives server-side
 * in `server/src/lib/jobs/handlers/quoteDecisionMspNotificationHandler.ts` and
 * runs `notifyMspOfQuoteDecision`, which isolates every channel and recipient.
 *
 * Enqueue failures are logged and swallowed: a notification can never turn a
 * committed decision into an error.
 */
import logger from '@alga-psa/core/logger';
import { enqueueImmediateJob } from '@alga-psa/core';

export const QUOTE_DECISION_MSP_NOTIFICATION_JOB = 'quote-decision-msp-notification';

export interface QuoteDecisionMspNotificationJobData extends Record<string, unknown> {
  tenantId: string;
  quoteId: string;
  decisionId: string;
}

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Enqueue the MSP notification for a committed quote decision. Never throws:
 * a missing/unavailable job runner must not fail the decision.
 */
export async function enqueueQuoteDecisionMspNotification(input: {
  tenant: string;
  quoteId: string;
  decisionId: string;
}): Promise<void> {
  try {
    await enqueueImmediateJob(QUOTE_DECISION_MSP_NOTIFICATION_JOB, {
      tenantId: input.tenant,
      quoteId: input.quoteId,
      decisionId: input.decisionId,
    });
  } catch (error) {
    logger.error('[quoteDecisionNotification] Could not enqueue the MSP notification job', {
      tenant: input.tenant,
      quoteId: input.quoteId,
      decisionId: input.decisionId,
      error: errorMessage(error),
    });
  }
}
