'use client';

import React from 'react';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

export interface SkipServicePeriodDialogTarget {
  clientName: string;
  contractLineLabel: string;
  periodLabel: string;
}

export interface SkipServicePeriodDialogProps {
  target: SkipServicePeriodDialogTarget | null;
  isSubmitting: boolean;
  error: string | null;
  onClose: () => void;
  onConfirm: () => void;
}

export const SkipServicePeriodDialog: React.FC<SkipServicePeriodDialogProps> = ({
  target,
  isSubmitting,
  error,
  onClose,
  onConfirm,
}) => {
  const { t } = useTranslation('msp/invoicing');

  return (
    <Dialog
      isOpen={target !== null}
      onClose={() => {
        if (!isSubmitting) {
          onClose();
        }
      }}
      title={t('automaticInvoices.skip.dialogTitle', {
        defaultValue: 'Skip service period',
      })}
      className="max-w-md"
      footer={(
        <FormActions
          id="skip-period"
          cancelId="cancel-skip-period-button"
          saveId="confirm-skip-period-button"
          mode="edit"
          saveLabel={t('automaticInvoices.skip.confirmAction', { defaultValue: 'Skip period' })}
          isSaving={isSubmitting}
          onCancel={onClose}
          onSave={onConfirm}
        />
      )}
    >
      <DialogContent>
        <div className="space-y-block text-sm" data-testid="skip-period-dialog-content">
          <p className="text-muted-foreground">
            {t('automaticInvoices.skip.dialogDescription', {
              defaultValue:
                'No invoice will be created for this period. Only approved time assigned to this contract line within the 90-day lookback will bill on the next invoice; otherwise, restore the skipped period.',
            })}
          </p>
          {target ? (
            <dl className="space-y-fact rounded-md border border-border bg-[rgb(var(--color-card))] p-card">
              <div className="flex justify-between gap-card-x">
                <dt className="text-muted-foreground">
                  {t('automaticInvoices.skip.labels.client', { defaultValue: 'Client' })}
                </dt>
                <dd className="font-medium text-right">{target.clientName}</dd>
              </div>
              <div className="flex justify-between gap-card-x">
                <dt className="text-muted-foreground">
                  {t('automaticInvoices.skip.labels.contractLine', { defaultValue: 'Contract line' })}
                </dt>
                <dd className="font-medium text-right">{target.contractLineLabel}</dd>
              </div>
              <div className="flex justify-between gap-card-x">
                <dt className="text-muted-foreground">
                  {t('automaticInvoices.skip.labels.period', { defaultValue: 'Service period' })}
                </dt>
                <dd className="font-medium text-right">{target.periodLabel}</dd>
              </div>
            </dl>
          ) : null}
          {error ? (
            <Alert variant="destructive" data-testid="skip-period-error">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
};
