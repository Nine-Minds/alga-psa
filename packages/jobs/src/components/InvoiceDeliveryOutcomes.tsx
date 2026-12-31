'use client';

import React from 'react';
import { Badge, type BadgeVariant } from '@alga-psa/ui/components/Badge';
import { useTranslation } from 'react-i18next';
import type { InvoiceEmailDeliverySummary } from '../lib/jobService';

type Outcome = Pick<InvoiceEmailDeliverySummary['results'][number], 'status' | 'invoiceNumber' | 'finalizationPending'>;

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
        {summary.results.map(({ invoiceNumber, status, finalizationPending }, index) => (
          <li key={index} className="space-y-1 px-3 py-2">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium">
                {invoiceNumber || t('sendEmail.outcomes.missingNumber', {
                  position: index + 1, defaultValue: 'Selected invoice {{position}}',
                })}
              </span>
              <Badge variant={variants[status]}>{outcomes[status]}</Badge>
            </div>
            {(guidance[status] || finalizationPending) && (
              <p className="text-muted-foreground">
                {finalizationPending
                  ? t('sendEmail.outcomes.finishing', { defaultValue: 'Delivery was accepted. The system will finish recording it automatically.' })
                  : guidance[status]}
              </p>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
