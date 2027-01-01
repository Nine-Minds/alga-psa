'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@alga-psa/ui/components/Button';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Form } from '@alga-psa/ui/components/Form';
import { FormField } from '@alga-psa/ui/components/FormField';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { formatCurrencyFromMinorUnits } from '@alga-psa/core';
import { toast } from 'react-hot-toast';
import type { ICreditTracking } from '@alga-psa/types';
import { expireCredit } from './actions';

interface ExpireCreditDialogProps {
  credit: (ICreditTracking & { client_name?: string }) | null;
  onClose: () => void;
}

export default function ExpireCreditDialog({ credit, onClose }: ExpireCreditDialogProps) {
  const creditCurrency = credit?.currency_code || 'USD';
  const { t, i18n } = useTranslation('msp/credits');
  const router = useRouter();
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [isExpiring, setIsExpiring] = useState(false);

  useEffect(() => {
    if (credit) {
      setReason('');
      setError(null);
    }
  }, [credit]);

  const handleExpire = async () => {
    if (!credit || isExpiring) return;

    setIsExpiring(true);
    setError(null);

    try {
      const result = await expireCredit(credit.credit_id, reason.trim() || undefined);

      if (result.success) {
        toast.success(t('expireDialog.success', { defaultValue: 'Credit expired' }));
        window.dispatchEvent(new CustomEvent('alga:credits-changed'));
        router.refresh();
        onClose();
      } else {
        setError(t(result.messageKey ?? 'expireDialog.error', {
          ...result.messageParams,
          defaultValue: result.error || 'An error occurred while expiring the credit',
        }));
      }
    } catch (err) {
      console.error('Failed to expire credit:', err);
      setError(t('expireDialog.error', { defaultValue: 'An error occurred while expiring the credit' }));
    } finally {
      setIsExpiring(false);
    }
  };

  return (
    <Dialog
      isOpen={Boolean(credit)}
      onClose={onClose}
      title={t('expireDialog.title', { defaultValue: 'Expire credit' })}
      footer={
        <>
          <Button id="cancel-expire-credit-button" variant="outline" onClick={onClose}>
            {t('actions.cancel', { defaultValue: 'Cancel' })}
          </Button>
          <Button
            id="confirm-expire-credit-button"
            variant="destructive"
            type="submit"
            form="expire-credit-form"
            disabled={isExpiring}
          >
            {isExpiring
              ? t('expireDialog.expiring', { defaultValue: 'Expiring...' })
              : t('expireDialog.confirm', { defaultValue: 'Expire credit' })}
          </Button>
        </>
      }
    >
      <Form id="expire-credit-form" onSubmit={() => void handleExpire()} error={error}>
        {credit && (
          <div className="space-y-field">
            <Alert variant="destructive">
              <AlertDescription>
                {t('expireDialog.warning', {
                  amount: formatCurrencyFromMinorUnits(Number(credit.remaining_amount), i18n.language, creditCurrency),
                  defaultValue: 'The client loses the remaining {{amount}}. You can\'t undo this.',
                })}
              </AlertDescription>
            </Alert>

            <div className="grid grid-cols-2 gap-head text-sm">
              <span className="text-[rgb(var(--color-text-500))]">
                {t('expireDialog.creditAmount', { defaultValue: 'Original' })}
              </span>
              <span className="font-medium text-right">{formatCurrencyFromMinorUnits(Number(credit.amount), i18n.language, creditCurrency)}</span>
              <span className="text-[rgb(var(--color-text-500))]">
                {t('expireDialog.remainingAmount', { defaultValue: 'Remaining' })}
              </span>
              <span className="font-medium text-right">{formatCurrencyFromMinorUnits(Number(credit.remaining_amount), i18n.language, creditCurrency)}</span>
            </div>

            <FormField label={t('expireDialog.reasonLabel', { defaultValue: 'Reason' })}>
              <TextArea
                id="expire-credit-reason"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder={t('expireDialog.reasonPlaceholder', { defaultValue: 'Explain why this credit is being expired...' })}
                rows={3}
              />
            </FormField>

          </div>
        )}
      </Form>
    </Dialog>
  );
}
