'use client';

import { Card } from '@alga-psa/ui/components/Card';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { JobDetail } from '@alga-psa/jobs';

interface JobStepHistoryProps {
  steps: JobDetail[];
}

export default function JobStepHistory({ steps }: JobStepHistoryProps) {
  const { t } = useTranslation('msp/jobs');
  const { formatDate } = useFormatters();

  return (
    <Card className="p-card">
      <h3 className="text-lg font-semibold text-[rgb(var(--color-text-900))] mb-head">
        {t('stepHistory.title', { defaultValue: 'Job steps' })}
      </h3>
      <div className="space-y-block">
        {steps.map((step) => (
          <div 
            key={step.id} 
            className="p-tile bg-[rgb(var(--color-border-50))] rounded-lg border border-[rgb(var(--color-border-200))]"
          >
            <div className="flex justify-between items-center mb-head">
              <div className="font-medium text-[rgb(var(--color-text-900))]">
                {step.stepName}
              </div>
              <div className={`text-sm font-medium px-inset-x py-fact rounded ${
                step.status === 'completed' ? 'chip-primary' :
                step.status === 'failed' ? 'chip-accent' : 
                'bg-[rgb(var(--color-border-100))] text-[rgb(var(--color-text-700))]'
              }`}>
                {t(`shared.statusLabels.${step.status}`, {
                  defaultValue: step.status.charAt(0).toUpperCase() + step.status.slice(1),
                })}
              </div>
            </div>
            {step.status !== 'completed' && typeof step.metadata?.deliveryDelayMessage === 'string' && (
              <p className="mb-fact text-sm text-[rgb(var(--color-text-700))]">{step.metadata.deliveryDelayMessage}</p>
            )}
            {step.status === 'completed' && step.metadata?.deliverySuppressionReason === 'bank-payment-pending' && (
              <p className="mb-fact text-sm text-[rgb(var(--color-text-700))]">
                {t('stepHistory.bankPaymentPending', { defaultValue: 'Email skipped because a bank payment is pending.' })}
              </p>
            )}
            {step.processedAt && (
              <div className="text-sm text-[rgb(var(--color-text-600))] mb-fact">
                <span className="font-medium">{t('stepHistory.labels.processed', { defaultValue: 'Processed:' })}</span> {formatDate(step.processedAt)}
              </div>
            )}
            {step.retryCount > 0 && (
              <div className="text-sm text-[rgb(var(--color-text-600))]">
                <span className="font-medium">{t('stepHistory.labels.retries', { defaultValue: 'Retries:' })}</span> {step.retryCount}
              </div>
            )}
          </div>
        ))}
      </div>
    </Card>
  );
}
