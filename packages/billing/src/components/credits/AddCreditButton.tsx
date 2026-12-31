'use client';

import { useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { CurrencyInput } from '@alga-psa/ui/components/CurrencyInput';
import { Input } from '@alga-psa/ui/components/Input';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import { ClientPicker } from '@alga-psa/ui/components/ClientPicker';
import { Form } from '@alga-psa/ui/components/Form';
import { FormField } from '@alga-psa/ui/components/FormField';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { isActionMessageError, isActionPermissionError, getErrorMessage } from '@alga-psa/ui/lib/errorHandling';
import { toast } from 'react-hot-toast';
import { toMinorUnits } from '@alga-psa/core';
import { grantCredit } from '@alga-psa/billing/actions/creditActions';
import { useBillingClient } from '../../hooks/useBillingClient';

export default function AddCreditButton() {
  const { t, i18n } = useTranslation('msp/credits');
  const router = useRouter();

  const [isAddCreditModalOpen, setIsAddCreditModalOpen] = useState(false);
  const [selectedClient, setSelectedClient] = useState<string | null>(null);
  const [amount, setAmount] = useState<number | undefined>(undefined);
  const [expirationDate, setExpirationDate] = useState<Date | undefined>(undefined);
  const [description, setDescription] = useState('');
  const [filterState, setFilterState] = useState<'all' | 'active' | 'inactive'>('active');
  const [clientTypeFilter, setClientTypeFilter] = useState<'all' | 'company' | 'individual'>('all');
  const submitting = useRef(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { client: selectedClientRecord, isLoading: isClientLoading } = useBillingClient(selectedClient);
  const currencyCode = selectedClientRecord?.default_currency_code || 'USD';

  const resetForm = () => {
    setSelectedClient(null);
    setAmount(undefined);
    setExpirationDate(undefined);
    setDescription('');
    setError(null);
  };

  const handleClose = () => {
    setIsAddCreditModalOpen(false);
    resetForm();
  };

  const handleAddCredit = async () => {
    if (submitting.current || isClientLoading || !selectedClientRecord || !selectedClient || amount === undefined) return;
    submitting.current = true;

    try {
      setIsSubmitting(true);
      setError(null);

      // The ledger stores minor units; the form takes major units.
      const amountInMinorUnits = toMinorUnits(amount, i18n.language, currencyCode);

      const result = await grantCredit(
        selectedClient,
        amountInMinorUnits,
        expirationDate ? expirationDate.toISOString() : undefined,
        description.trim() || undefined,
      );
      if (isActionMessageError(result) || isActionPermissionError(result)) {
        setError(getErrorMessage(result));
        return;
      }

      toast.success(t('addCredit.success', { defaultValue: 'Credit added successfully' }));
      window.dispatchEvent(new CustomEvent('alga:credits-changed'));
      handleClose();
      router.refresh();
    } catch (submitError) {
      console.error('Error adding credit:', submitError);
      setError(t('addCredit.errors.submitFailed', {
        defaultValue: 'Failed to add credit. Please try again.',
      }));
    } finally {
      submitting.current = false;
      setIsSubmitting(false);
    }
  };

  return (
    <>
      <CreateButton
        id="add-credit-button"
        variant="default"
        onClick={() => setIsAddCreditModalOpen(true)}
        label={t('actions.newCredit', { defaultValue: 'New credit' })}
      />

      <Dialog
        isOpen={isAddCreditModalOpen}
        onClose={handleClose}
        title={t('addCredit.title', { defaultValue: 'New credit' })}
        footer={
          <FormActions
            id="add-credit-button"
            cancelId="cancel-add-credit-button"
            saveId="submit-add-credit-button"
            mode="create"
            isSaving={isSubmitting}
            saveDisabled={isClientLoading}
            onCancel={handleClose}
            form="add-credit-button-form"
          />
        }
      >
        <Form id="add-credit-button-form" onSubmit={() => void handleAddCredit()} error={error}>
          <p className="text-sm text-muted-foreground">
            {t('addCredit.description', {
              defaultValue: 'The credit is available to the client right away.',
            })}
          </p>

          <FormField
            label={t('addCredit.fields.client', { defaultValue: 'Client' })}
            required
            error={!selectedClient
              ? t('common:form.missing.selectClient', { defaultValue: 'Select a client.' })
              : !isClientLoading && !selectedClientRecord
                ? t('addCredit.errors.loadClientsFailed', { defaultValue: 'Failed to load clients. Please try again.' })
                : null}
          >
            <ClientPicker
              id="add-credit-client-picker"
              selectedClientId={selectedClient}
              onSelect={setSelectedClient}
              filterState={filterState}
              onFilterStateChange={setFilterState}
              clientTypeFilter={clientTypeFilter}
              onClientTypeFilterChange={setClientTypeFilter}
            />
          </FormField>

          <FormField
            label={t('addCredit.fields.amount', { defaultValue: 'Amount' })}
            required
            error={!amount
              ? t('common:form.missing.enterAmount', { defaultValue: 'Enter an amount.' })
              : (amount === undefined || isNaN(amount) || amount <= 0)
                ? t('addCredit.errors.validAmount', { defaultValue: 'Please enter a valid amount' })
                : null}
          >
            <CurrencyInput
              id="add-credit-amount"
              value={amount}
              onChange={setAmount}
              currencyCode={currencyCode}
            />
          </FormField>

          <FormField label={t('addCredit.fields.description', { defaultValue: 'Description' })}>
            <Input
              id="add-credit-description"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder={t('addCredit.placeholders.description', {
                defaultValue: 'Reason for the credit',
              })}
            />
          </FormField>

          <FormField
            label={t('addCredit.fields.expirationDate', { defaultValue: 'Expiration date' })}
            help={t('addCredit.hints.expirationDate', {
              defaultValue: 'Leave blank to use the default expiration.',
            })}
          >
            <DatePicker
              id="add-credit-expiration-date"
              placeholder={t('addCredit.placeholders.expirationDate', { defaultValue: 'Select expiration date' })}
              clearable
              value={expirationDate}
              onChange={setExpirationDate}
              minDate={new Date()}
            />
          </FormField>
        </Form>
      </Dialog>
    </>
  );
}
