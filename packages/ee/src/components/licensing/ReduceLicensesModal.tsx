/**
 * CE Stub for Reduce Licenses Modal
 * In CE builds, '@ee/components/licensing/ReduceLicensesModal' resolves here
 */
'use client';

import React from 'react';
import { Button } from '@alga-psa/ui/components/Button';
import { Dialog, DialogDescription } from '@alga-psa/ui/components/Dialog';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

interface ReduceLicensesModalProps {
  isOpen: boolean;
  onClose: () => void;
  currentLicenseCount: number;
  activeUserCount: number;
  onSuccess?: () => void;
}

export default function ReduceLicensesModal({
  isOpen,
  onClose,
}: ReduceLicensesModalProps) {
  const { t } = useTranslation('msp/licensing');
  const { t: tCommon } = useTranslation('common');

  return (
    <Dialog
      id="reduce-licenses"
      isOpen={isOpen}
      onClose={onClose}
      title={t('reduceModal.title', { defaultValue: 'Reduce licenses' })}
      className="max-w-md"
      footer={
        <Button id="reduce-licenses-close-btn" onClick={onClose}>
          {tCommon('actions.close', { defaultValue: 'Close' })}
        </Button>
      }
    >
      <DialogDescription className="text-muted-foreground">
        {t('reduceModal.enterpriseOnly', {
          defaultValue: 'This feature is only available in Pro.'
        })}
      </DialogDescription>
    </Dialog>
  );
}
