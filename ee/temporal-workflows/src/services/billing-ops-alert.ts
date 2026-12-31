import { Context } from '@temporalio/activity';

export interface BillingOpsAlertInput {
  tenantId: string;
  subject: string;
  title: string;
  lines: string[];
  entityType: string;
  entityId: string;
}

export type BillingOpsAlertResult =
  | { sent: true }
  | { sent: false; reason: 'no_recipient' | 'send_failed' };

/** Billing-ops recipients, shared by every manual-review alert the worker sends. */
export function billingOpsAlertRecipient(): string | undefined {
  return process.env.REACTIVATION_REFUND_ALERT_EMAIL || process.env.BILLING_OPS_EMAIL || undefined;
}

/** Email billing ops. Never throws: a failed send is logged and reported in the result. */
export async function sendBillingOpsAlert(input: BillingOpsAlertInput): Promise<BillingOpsAlertResult> {
  const opsEmail = billingOpsAlertRecipient();
  if (!opsEmail) {
    return { sent: false, reason: 'no_recipient' };
  }

  try {
    const { emailService: emailServicePromise } = await import('./email-service.js');
    const emailServiceInstance = await emailServicePromise;
    await emailServiceInstance.sendEmail({
      to: opsEmail,
      from: 'info@nineminds.com',
      subject: input.subject,
      html: [`<h1>${input.title}</h1>`, ...input.lines.map((line) => `<p>${line}</p>`)].join(''),
      text: [input.title, ...input.lines].join('\n'),
      metadata: {
        tenantId: input.tenantId,
        entityType: input.entityType,
        entityId: input.entityId,
      },
    });
    return { sent: true };
  } catch (error) {
    Context.current().log.error('Failed to send billing ops alert email', {
      error: error instanceof Error ? error.message : 'Unknown error',
      tenantId: input.tenantId,
      subject: input.subject,
    });
    return { sent: false, reason: 'send_failed' };
  }
}
