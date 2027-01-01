'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { Dialog, DialogContent, DialogFooter } from '@alga-psa/ui/components/Dialog';
import { CurrencyInput } from '@alga-psa/ui/components/CurrencyInput';
import { Input } from '@alga-psa/ui/components/Input';
import { Label } from '@alga-psa/ui/components/Label';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import { ClientPicker } from '@alga-psa/ui/components/ClientPicker';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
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
    if (!selectedClient || !amount) {
      setError(t('addCredit.errors.allFieldsRequired', {
        defaultValue: 'Please select a client and enter an amount',
      }));
      return;
    }

    if (amount === undefined || isNaN(amount) || amount <= 0) {
      setError(t('addCredit.errors.validAmount', { defaultValue: 'Please enter a valid amount' }));
      return;
    }

    try {
      setIsSubmitting(true);
      setError(null);

      // The ledger stores minor units (cents); the form takes major units.
      const amountInCents = toMinorUnits(amount, i18n.language, currencyCode);

      const result = await grantCredit(
        selectedClient,
        amountInCents,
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
        title={t('actions.addCredit', { defaultValue: 'Add credit' })}
      >
        <DialogContent>
          <div className="space-y-field">
            <p className="text-sm text-muted-foreground">
              {t('addCredit.description', {
                defaultValue: 'The credit is available to the client right away.',
              })}
            </p>

            {error && (
              <Alert variant="destructive">
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            )}

            <div>
              <Label className="text-sm font-medium">
                {t('addCredit.fields.client', { defaultValue: 'Client' })}{' '}
                <span className="text-[rgb(var(--color-destructive))]">*</span>
              </Label>
              <div className="mt-label">
                <ClientPicker
                  id="add-credit-client-picker"
                  selectedClientId={selectedClient}
                  onSelect={setSelectedClient}
                  filterState={filterState}
                  onFilterStateChange={setFilterState}
                  clientTypeFilter={clientTypeFilter}
                  onClientTypeFilterChange={setClientTypeFilter}
                />
              </div>
            </div>

            <div>
              <CurrencyInput
                id="add-credit-amount"
                label={t('addCredit.fields.amount', { defaultValue: 'Amount' })}
                required
                value={amount}
                onChange={setAmount}
                currencyCode={currencyCode}
              />
            </div>

            <div>
              <Input
                id="add-credit-description"
                label={t('addCredit.fields.description', { defaultValue: 'Description (optional)' })}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder={t('addCredit.placeholders.description', {
                  defaultValue: 'Reason for the credit',
                })}
              />
            </div>

            <div>
              <Label htmlFor="add-credit-expiration-date" className="text-sm font-medium">
                {t('addCredit.fields.expirationDate', { defaultValue: 'Expiration date (optional)' })}
              </Label>
              <div className="mt-label">
                <DatePicker
                  id="add-credit-expiration-date"
                  label={t('addCredit.fields.expirationDate', { defaultValue: 'Expiration date (optional)' })}
                  clearable
                  value={expirationDate}
                  onChange={setExpirationDate}
                  minDate={new Date()}
                />
              </div>
              <p className="text-xs text-[rgb(var(--color-text-500))] mt-help">
                {t('addCredit.hints.expirationDate', {
                  defaultValue: 'Leave blank to use the default expiration.',
                })}
              </p>
            </div>
          </div>
        </DialogContent>
        <DialogFooter>
          <Button
            id="cancel-add-credit-button"
            variant="outline"
            onClick={handleClose}
            disabled={isSubmitting}
          >
            {t('actions.cancel', { defaultValue: 'Cancel' })}
          </Button>
          <Button
            id="submit-add-credit-button"
            onClick={handleAddCredit}
            disabled={isSubmitting || isClientLoading || !selectedClient || !amount}
          >
            {isSubmitting
              ? t('addCredit.submitting', { defaultValue: 'Adding...' })
              : t('actions.addCredit', { defaultValue: 'Add credit' })}
          </Button>
        </DialogFooter>
      </Dialog>
    </>
  );
}
