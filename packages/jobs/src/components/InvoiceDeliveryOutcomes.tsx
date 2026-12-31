'use client';

import React from 'react';
import { Badge, type BadgeVariant } from '@alga-psa/ui/components/Badge';
import { useTranslation } from 'react-i18next';
import type { InvoiceEmailDeliverySummary } from '../lib/jobService';

type Outcome = Pick<InvoiceEmailDeliverySummary['results'][number], 'status' | 'invoiceNumber' | 'finalizationPending' |
  'manualReconciliationReference' | 'progressRecordingFailed' | 'guidance'>;

const variants: Record<Outcome['status'], BadgeVariant> = {
  sent: 'success',
  pending: 'primary',
  failed: 'error',
  uncertain: 'warning',
  suppressed: 'default',
};

export function InvoiceDeliveryOutcomes({
  summary,
}: {
  summary: Omit<InvoiceEmailDeliverySummary, 'results'> & { results: Outcome[] };
}) {
  const { t } = useTranslation('msp/invoicing');
  const outcomes = {
    sent: t('sendEmail.outcomes.sent', { defaultValue: 'Sent' }),
    pending: t('sendEmail.outcomes.pending', { defaultValue: 'Pending' }),
    failed: t('sendEmail.outcomes.failed', { defaultValue: 'Failed' }),
    uncertain: t('sendEmail.outcomes.unconfirmed', { defaultValue: 'Unconfirmed' }),
    suppressed: t('sendEmail.outcomes.suppressed', { defaultValue: 'Suppressed' }),
  };
  const guidance = {
    sent: null,
    pending: t('sendEmail.outcomes.leaveQueued', { defaultValue: 'Leave this delivery queued.' }),
    failed: t('sendEmail.outcomes.retry', { defaultValue: 'Retry after resolving the cause.' }),
    uncertain: t('sendEmail.outcomes.checkDelivery', { defaultValue: 'Check delivery before sending again.' }),
    suppressed: t('sendEmail.outcomes.paymentPending', { defaultValue: 'Payment is already processing.' }),
  };

  const specificGuidance = {
    previousDeliveryPending: t('sendEmail.outcomes.previousDeliveryPending', { defaultValue: 'Resolve the previous delivery before sending an updated PDF.' }),
    providerRefused: t('sendEmail.outcomes.providerRefused', { defaultValue: 'The email provider refused delivery. Resolve the refusal before retrying.' }),
    preflightExhausted: t('sendEmail.outcomes.preflightExhausted', { defaultValue: 'The email was never sent. Resolve the delivery setup or attachment issue before retrying.' }),
    reconcileDelivery: t('sendEmail.outcomes.reconcileDelivery', { defaultValue: 'Reconcile the delivery with the email provider.' }),
    deliveryRecorded: t('sendEmail.outcomes.deliveryRecorded', { defaultValue: 'The email provider accepted delivery and the PDF was filed.' }),
  };
  const guidanceFor = (outcome: Outcome) => {
    if (outcome.manualReconciliationReference) {
      if (outcome.status !== 'sent') return t('sendEmail.outcomes.reconciliationPending', {
        defaultValue: 'Reconcile delivery reference {{reference}} with the email provider before retrying.',
        reference: outcome.manualReconciliationReference,
      });
      return t('sendEmail.outcomes.manualReconciliation', {
        defaultValue: 'Delivery was accepted. Reconcile it manually using delivery reference {{reference}}.',
        reference: outcome.manualReconciliationReference,
      });
    }
    if (outcome.finalizationPending) return t('sendEmail.outcomes.finishing', {
      defaultValue: 'Delivery was accepted. The system will finish recording it automatically.',
    });
    return outcome.guidance ? specificGuidance[outcome.guidance] : guidance[outcome.status];
  };

  return (
    <div className="space-y-3 text-sm">
      <p>
        {t('sendEmail.outcomes.summary', {
          successCount: summary.successCount,
          pendingCount: summary.pendingCount,
          failureCount: summary.failureCount,
          uncertainCount: summary.uncertainCount,
          suppressedCount: summary.suppressedCount,
          defaultValue: '{{successCount}} sent, {{pendingCount}} pending, {{failureCount}} failed, {{uncertainCount}} unconfirmed, {{suppressedCount}} suppressed',
        })}
      </p>
      <ul className="divide-y rounded-md border">
        {summary.results.map((outcome, index) => {
          const { invoiceNumber, status, progressRecordingFailed } = outcome;
          const message = guidanceFor(outcome);
          return (
          <li key={index} className="space-y-1 px-3 py-2">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium">
                {invoiceNumber || t('sendEmail.outcomes.missingNumber', {
                  position: index + 1, defaultValue: 'Selected invoice {{position}}',
                })}
              </span>
              <Badge variant={variants[status]}>{outcomes[status]}</Badge>
            </div>
            {message && <p className="text-muted-foreground">{message}</p>}
            {progressRecordingFailed && <p className="text-muted-foreground">
              {t('sendEmail.outcomes.progressRecordingFailed', {
                defaultValue: 'Some job details could not be recorded. The delivery outcome above still applies.',
              })}
            </p>}
          </li>
          );
        })}
      </ul>
    </div>
  );
}
