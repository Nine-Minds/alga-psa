'use client';

import React, { useEffect, useState } from 'react';
import { Dialog, DialogContent, DialogFooter } from '@alga-psa/ui/components/Dialog';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { CurrencyInput } from '@alga-psa/ui/components/CurrencyInput';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

interface EditPlanServiceQuantityDialogProps {
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  planId: string;
  serviceId: string;
  serviceName: string;
  currentQuantity: number;
  /** When provided, allows editing a per-unit rate override (in cents). */
  currencyCode?: string;
  currentUnitRateCents?: number | null;
  onSave: (updates: { quantity: number; unitRateCents?: number | null }) => Promise<void> | void;
}

export const EditPlanServiceQuantityDialog: React.FC<EditPlanServiceQuantityDialogProps> = ({
  isOpen,
  onOpenChange,
  serviceName,
  currentQuantity,
  currencyCode,
  currentUnitRateCents,
  onSave
}) => {
  const { t } = useTranslation('msp/contract-lines');
  const [quantity, setQuantity] = useState<number | undefined>(currentQuantity);
  const [rate, setRate] = useState<number | undefined>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (isOpen) {
      setQuantity(currentQuantity);
      setRate(currentUnitRateCents == null ? undefined : Number(currentUnitRateCents) / 100);
      setError(null);
    }
  }, [isOpen, currentQuantity, currentUnitRateCents]);

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (quantity === undefined || quantity <= 0) {
      setError(t('forms.editQuantity.errors.quantityGreaterThanZero', {
        defaultValue: 'Quantity must be greater than zero',
      }));
      return;
    }

    try {
      setSaving(true);
      let unitRateCents: number | null | undefined = undefined;
      if (currentUnitRateCents !== undefined) {
        unitRateCents = rate === undefined ? null : Math.round(rate * 100);
      }

      await onSave({ quantity, unitRateCents });
      onOpenChange(false);
    } catch (err: any) {
      console.error(t('forms.editQuantity.errors.updateFailed', { defaultValue: 'Failed to update quantity' }), err);
      setError(err?.message ?? t('forms.editQuantity.errors.updateFailed', { defaultValue: 'Failed to update quantity' }));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      isOpen={isOpen}
      onClose={() => onOpenChange(false)}
      title={t('forms.editQuantity.dialogTitle', { defaultValue: 'Edit service quantity' })}
    >
      <form onSubmit={handleSubmit}>
        <DialogContent className="space-y-field">
          <div>
            <p className="text-sm text-muted-foreground">{serviceName}</p>
            <label className="block text-sm font-medium mt-block" htmlFor="service-quantity-input">
              {t('forms.editQuantity.labels.quantity', { defaultValue: 'Quantity' })}
            </label>
            <NumericInput
              id="service-quantity-input"
              maxDecimals={0}
              min={1}
              value={quantity}
              onChange={setQuantity}
            />

            {currentUnitRateCents !== undefined && (
              <>
                <label className="block text-sm font-medium mt-block" htmlFor="service-rate-input">
                  {t('forms.editQuantity.labels.unitPriceOverrideOptional', {
                    defaultValue: 'Unit price override (optional)',
                  })}
                </label>
                <CurrencyInput
                  id="service-rate-input"
                  placeholder=""
                  currencyCode={currencyCode}
                  min={0}
                  value={rate}
                  onChange={setRate}
                />
                <p className="mt-help text-xs text-muted-foreground">
                  {t('forms.editQuantity.helperText', {
                    defaultValue: "Leave blank to use the product catalog price for this contract's currency.",
                  })}
                </p>
              </>
            )}

            {error && <p className="mt-fact text-sm text-red-600">{error}</p>}
          </div>
        </DialogContent>
        <DialogFooter>
          <FormActions
            id="edit-plan-service-quantity"
            mode="edit"
            isSaving={saving}
            onCancel={() => onOpenChange(false)}
          />
        </DialogFooter>
      </form>
    </Dialog>
  );
};

export default EditPlanServiceQuantityDialog;
