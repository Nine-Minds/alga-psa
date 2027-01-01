'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import { Form } from '@alga-psa/ui/components/Form';
import { FormField } from '@alga-psa/ui/components/FormField';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { formatCurrencyFromMinorUnits, formatDateOnly } from '@alga-psa/core';
import { toast } from 'react-hot-toast';
import type { ICreditTracking } from '@alga-psa/types';
import { updateCreditExpirationDate } from './actions';

interface EditCreditExpirationDialogProps {
  credit: (ICreditTracking & { client_name?: string }) | null;
  onClose: () => void;
}

export default function EditCreditExpirationDialog({ credit, onClose }: EditCreditExpirationDialogProps) {
  const creditCurrency = credit?.currency_code || 'USD';
  const { t, i18n } = useTranslation('msp/credits');
  const router = useRouter();
  const [expirationDate, setExpirationDate] = useState<Date | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);

  useEffect(() => {
    if (credit) {
      setExpirationDate(credit.expiration_date ? new Date(credit.expiration_date) : undefined);
      setError(null);
    }
  }, [credit]);

  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const pastDate = expirationDate && expirationDate < today;

  const handleSave = async () => {
    if (!credit || isSaving || pastDate) return;
    setIsSaving(true);
    setError(null);

    try {
      const result = await updateCreditExpirationDate(
        credit.credit_id,
        expirationDate ? expirationDate.toISOString() : null
      );

      if (result.success) {
        toast.success(t('expirationDialog.updateSuccess', { defaultValue: 'Credit expiration updated' }));
        window.dispatchEvent(new CustomEvent('alga:credits-changed'));
        router.refresh();
        onClose();
      } else {
        setError(t(result.messageKey ?? 'expirationDialog.updateError', {
          ...result.messageParams,
          defaultValue: result.error || 'An error occurred while updating the expiration date',
        }));
      }
    } catch (err) {
      console.error('Failed to update credit expiration:', err);
      setError(t('expirationDialog.updateError', { defaultValue: 'An error occurred while updating the expiration date' }));
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <Dialog
      isOpen={Boolean(credit)}
      onClose={onClose}
      title={t('expirationDialog.title', { defaultValue: 'Edit expiration date' })}
      footer={
        <FormActions
          id="edit-credit"
          cancelId="cancel-edit-credit-button"
          saveId="save-edit-credit-button"
          mode="edit"
          isSaving={isSaving}
          onCancel={onClose}
          form="edit-credit-expiration-form"
        />
      }
    >
      <Form id="edit-credit-expiration-form" onSubmit={() => void handleSave()} error={error}>
        {credit && (
          <div className="space-y-field">
            <div className="grid grid-cols-2 gap-head text-sm">
              <span className="text-[rgb(var(--color-text-500))]">
                {t('expirationDialog.creditAmount', { defaultValue: 'Original' })}
              </span>
              <span className="font-medium text-right">{formatCurrencyFromMinorUnits(Number(credit.amount), i18n.language, creditCurrency)}</span>
              <span className="text-[rgb(var(--color-text-500))]">
                {t('expirationDialog.remainingAmount', { defaultValue: 'Remaining' })}
              </span>
              <span className="font-medium text-right">{formatCurrencyFromMinorUnits(Number(credit.remaining_amount), i18n.language, creditCurrency)}</span>
              <span className="text-[rgb(var(--color-text-500))]">
                {t('expirationDialog.currentExpiration', { defaultValue: 'Current expiration' })}
              </span>
              <span className="font-medium text-right">
                {credit.expiration_date
                  ? formatDateOnly(new Date(credit.expiration_date))
                  : t('expirationDialog.noExpiration', { defaultValue: 'No expiration' })}
              </span>
            </div>

            <FormField
              label={t('expirationDialog.newExpirationDate', { defaultValue: 'New expiration date' })}
              error={pastDate ? t('expirationDialog.pastDateError', { defaultValue: 'Expiration date cannot be in the past' }) : null}
              help={t('expirationDialog.clearHint', { defaultValue: 'Clear the date to remove the expiration.' })}
            >
              <DatePicker
                id="edit-credit-expiration-date"
                placeholder={t('addCredit.placeholders.expirationDate', { defaultValue: 'Select expiration date' })}
                clearable
                value={expirationDate}
                onChange={setExpirationDate}
                minDate={new Date()}
              />
            </FormField>

          </div>
        )}
      </Form>
    </Dialog>
  );
}
