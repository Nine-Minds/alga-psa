'use client';

import React from 'react';
import { Button } from '@alga-psa/ui/components/Button';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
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
        <div className="flex justify-end space-x-2">
          <Button
            id="cancel-skip-period-button"
            variant="outline"
            onClick={onClose}
            disabled={isSubmitting}
          >
            {t('common.actions.cancel', { defaultValue: 'Cancel' })}
          </Button>
          <Button
            id="confirm-skip-period-button"
            onClick={onConfirm}
            disabled={isSubmitting}
          >
            {isSubmitting
              ? t('automaticInvoices.skip.confirming', { defaultValue: 'Skipping…' })
              : t('automaticInvoices.skip.confirmAction', { defaultValue: 'Skip period' })}
          </Button>
        </div>
      )}
    >
      <DialogContent>
        <div className="space-y-3 text-sm" data-testid="skip-period-dialog-content">
          <p className="text-muted-foreground">
            {t('automaticInvoices.skip.dialogDescription', {
              defaultValue:
                'No invoice will be created for this period. Only approved time assigned to this contract line within the 90-day lookback will bill on the next invoice; otherwise, restore the skipped period.',
            })}
          </p>
          {target ? (
            <dl className="space-y-1.5 rounded-md border border-border bg-[rgb(var(--color-card))] p-3">
              <div className="flex justify-between gap-4">
                <dt className="text-muted-foreground">
                  {t('automaticInvoices.skip.labels.client', { defaultValue: 'Client' })}
                </dt>
                <dd className="font-medium text-right">{target.clientName}</dd>
              </div>
              <div className="flex justify-between gap-4">
                <dt className="text-muted-foreground">
                  {t('automaticInvoices.skip.labels.contractLine', { defaultValue: 'Contract line' })}
                </dt>
                <dd className="font-medium text-right">{target.contractLineLabel}</dd>
              </div>
              <div className="flex justify-between gap-4">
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
