'use client';

import React from 'react';
import { Dialog, DialogContent, DialogDescription } from '@alga-psa/ui/components/Dialog';
import { Button } from '@alga-psa/ui/components/Button';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

interface AlgaPayDisconnectDialogProps {
  isOpen: boolean;
  merchantName: string | null;
  busy: boolean;
  onClose: () => void;
  onConfirm: () => void;
}

export function AlgaPayDisconnectDialog({
  isOpen,
  merchantName,
  busy,
  onClose,
  onConfirm,
}: AlgaPayDisconnectDialogProps): React.JSX.Element {
  const { t } = useTranslation('msp/billing');

  const footer = (
    <div className="flex justify-end gap-toolbar">
      <Button
        id="algapay-disconnect-cancel-btn"
        variant="ghost"
        onClick={onClose}
        disabled={busy}
      >
        {t('payments.disconnectDialog.cancel', { defaultValue: 'Cancel' })}
      </Button>
      <Button
        id="algapay-disconnect-confirm-btn"
        variant="destructive"
        onClick={onConfirm}
        disabled={busy}
      >
        {busy
          ? t('payments.disconnectDialog.disconnecting', { defaultValue: 'Disconnecting...' })
          : t('payments.disconnectDialog.confirm', { defaultValue: 'Disconnect AlgaPay' })}
      </Button>
    </div>
  );

  return (
    <Dialog
      id="algapay-disconnect-dialog"
      isOpen={isOpen}
      onClose={onClose}
      title={t('payments.disconnectDialog.title', { defaultValue: 'Disconnect AlgaPay?' })}
      className="max-w-md"
      footer={footer}
    >
      <DialogContent>
        <div className="space-y-block text-sm text-[rgb(var(--color-text-700))]">
          <DialogDescription className="text-sm text-[rgb(var(--color-text-700))]">
            {merchantName
              ? t('payments.disconnectDialog.descriptionNamed', {
                  merchant: merchantName,
                  defaultValue:
                    'Disconnecting {{merchant}} immediately blocks new AlgaPay collection attempts from this installation.',
                })
              : t('payments.disconnectDialog.description', {
                  defaultValue:
                    'Disconnecting immediately blocks new AlgaPay collection attempts from this installation.',
                })}
          </DialogDescription>
          <p className="text-xs text-[rgb(var(--color-text-500))]">
            {t('payments.disconnectDialog.historyPreserved', {
              defaultValue:
                'Existing financial history, invoice records, and allocations are preserved. Any in-flight payments remain available for reconciliation.',
            })}
          </p>
        </div>
      </DialogContent>
    </Dialog>
  );
}
