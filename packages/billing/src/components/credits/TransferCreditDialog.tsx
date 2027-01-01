'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { CurrencyInput } from '@alga-psa/ui/components/CurrencyInput';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { ClientPicker } from '@alga-psa/ui/components/ClientPicker';
import { Form } from '@alga-psa/ui/components/Form';
import { FormField } from '@alga-psa/ui/components/FormField';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { formatCurrencyFromMinorUnits, fromMinorUnits, toMinorUnits } from '@alga-psa/core';
import { toast } from 'react-hot-toast';
import type { CreditRow } from './CreditsTable';
import { transferCreditToClient } from './actions';
import { useBillingClient } from '../../hooks/useBillingClient';

interface TransferCreditDialogProps {
  credit: CreditRow | null;
  onClose: () => void;
}

export default function TransferCreditDialog({ credit, onClose }: TransferCreditDialogProps) {
  const creditCurrency = credit?.currency_code || 'USD';
  const { t, i18n } = useTranslation('msp/credits');
  const router = useRouter();
  const [filterState, setFilterState] = useState<'all' | 'active' | 'inactive'>('all');
  const [targetClientId, setTargetClientId] = useState<string | null>(null);
  const [amount, setAmount] = useState<number | undefined>(undefined);
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const submitting = useRef(false);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const remaining = credit ? Number(credit.remaining_amount) : 0;

  useEffect(() => {
    if (credit) {
      setTargetClientId(null);
      setAmount(fromMinorUnits(remaining, i18n.language, creditCurrency));
      setReason('');
      setError(null);
    }
  }, [credit]); // eslint-disable-line react-hooks/exhaustive-deps

  const { client: targetClient, isLoading: isClientLoading } = useBillingClient(targetClientId);

  const amountInMinorUnits = amount === undefined || !Number.isFinite(amount)
    ? 0
    : toMinorUnits(amount, i18n.language, creditCurrency);
  const available = formatCurrencyFromMinorUnits(remaining, i18n.language, creditCurrency);
  const currencyMismatch = targetClient && (targetClient.default_currency_code || 'USD') !== creditCurrency;

  const handleTransfer = async () => {
    if (submitting.current || !credit || !targetClientId || isClientLoading || !targetClient || currencyMismatch) return;
    if (amountInMinorUnits <= 0 || amountInMinorUnits > remaining) return;

    submitting.current = true;

    setIsSubmitting(true);
    setError(null);

    try {
      const result = await transferCreditToClient(
        credit.credit_id,
        targetClientId,
        amountInMinorUnits,
        reason.trim() || undefined
      );

      if (result.success) {
        toast.success(t('transferDialog.success', { defaultValue: 'Credit transferred' }));
        window.dispatchEvent(new CustomEvent('alga:credits-changed'));
        router.refresh();
        onClose();
      } else {
        setError(t(result.messageKey ?? 'transferDialog.error', {
          ...result.messageParams,
          defaultValue: result.error || 'An error occurred while transferring the credit',
        }));
      }
    } catch (err) {
      console.error('Failed to transfer credit:', err);
      setError(t('transferDialog.error', { defaultValue: 'An error occurred while transferring the credit' }));
    } finally {
      submitting.current = false;
      setIsSubmitting(false);
    }
  };

  const newRemaining = remaining - amountInMinorUnits;

  return (
    <Dialog
      isOpen={Boolean(credit)}
      onClose={onClose}
      title={t('transferDialog.title', { defaultValue: 'Transfer credit' })}
      footer={
        <FormActions
          id="transfer-credit"
          cancelId="cancel-transfer-credit-button"
          saveId="confirm-transfer-credit-button"
          mode="create"
          saveLabel={t('transferDialog.confirm', { defaultValue: 'Transfer credit' })}
          isSaving={isSubmitting}
          saveDisabled={isClientLoading}
          onCancel={onClose}
          form="transfer-credit-form"
        />
      }
    >
      <Form id="transfer-credit-form" onSubmit={() => void handleTransfer()} error={error}>
        <p className="text-sm text-[rgb(var(--color-text-500))]">
          {t('transferDialog.description', { defaultValue: 'Move credit from this client to another.' })}
        </p>

        {credit && (
          <>
            <FormField
              label={t('transferDialog.fields.targetClient', { defaultValue: 'To client' })}
              required
              error={!targetClientId
                ? t('transferDialog.errors.selectClient', { defaultValue: 'Select a client to transfer to' })
                : !isClientLoading && !targetClient
                  ? t('addCredit.errors.loadClientsFailed', { defaultValue: 'Failed to load clients. Please try again.' })
                  : currencyMismatch
                    ? t('transferDialog.hints.currencyMismatch', { defaultValue: 'Select a client that uses the same currency.' })
                    : null}
            >
              <div>
                <ClientPicker
                  id="transfer-credit-client-picker"
                  selectedClientId={targetClientId}
                  onSelect={setTargetClientId}
                  filterState={filterState}
                  onFilterStateChange={setFilterState}
                  disabledClientIds={new Set([credit.client_id])}
                />
                {targetClientId && targetClient && !currencyMismatch && (
                  <p className="mt-help text-xs text-[rgb(var(--color-text-500))]">
                    {t('transferDialog.hints.currencyMatch', { defaultValue: 'The selected client uses the same currency.' })}
                  </p>
                )}
              </div>
            </FormField>

            <FormField
              label={t('transferDialog.fields.amount', { defaultValue: 'Amount' })}
              required
              error={(amountInMinorUnits <= 0)
                ? t('transferDialog.errors.validAmount', { defaultValue: 'Enter an amount greater than zero' })
                : (amountInMinorUnits > remaining)
                  ? t('transferDialog.errors.exceedsRemaining', {
                    amount: available,
                    defaultValue: 'The transfer cannot exceed the remaining {{amount}}',
                  })
                  : null}
            >
              <div className="space-y-head">
                <CurrencyInput
                  id="transfer-credit-amount"
                  value={amount}
                  onChange={setAmount}
                  currencyCode={creditCurrency}
                />
                <p className="text-xs text-muted-foreground">
                  {t('transferDialog.hints.amount', {
                    amount: available,
                    defaultValue: 'Up to {{amount}} available',
                  })}
                </p>
              </div>
            </FormField>

            <FormField label={t('transferDialog.fields.reason', { defaultValue: 'Reason' })}>
              <TextArea
                id="transfer-credit-reason"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder={t('transferDialog.placeholders.reason', { defaultValue: 'Why is this credit being transferred?' })}
                rows={2}
              />
            </FormField>

            <div className="bg-[rgb(var(--color-border-100))] p-tile rounded-md">
              <div className="grid grid-cols-2 gap-head text-sm">
                <span className="text-[rgb(var(--color-text-500))]">
                  {t('transferDialog.impact.current', { defaultValue: 'Current remaining' })}:
                </span>
                <span className="font-medium text-right">{available}</span>
                <span className="text-[rgb(var(--color-text-500))]">
                  {t('transferDialog.impact.after', { defaultValue: 'Remaining after transfer' })}:
                </span>
                <span className="font-medium text-right">{formatCurrencyFromMinorUnits(Math.max(0, newRemaining), i18n.language, creditCurrency)}</span>
              </div>
            </div>
          </>
        )}
      </Form>
    </Dialog>
  );
}
