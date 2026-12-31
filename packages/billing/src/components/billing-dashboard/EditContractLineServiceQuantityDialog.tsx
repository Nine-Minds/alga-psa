'use client'

import React, { useState, useEffect } from 'react';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { numberToText, textToNumber } from '@alga-psa/ui/lib/numberText';
import { Form } from '@alga-psa/ui/components/Form';
import { FormField } from '@alga-psa/ui/components/FormField';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

export interface EditContractLineServiceQuantityDialogProps {
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  contractLineId: string;
  serviceId: string;
  serviceName: string;
  currentQuantity: number;
  onSave: (contractLineId: string, serviceId: string, newQuantity: number) => Promise<void>;
}

export function EditContractLineServiceQuantityDialog({
  isOpen,
  onOpenChange,
  contractLineId,
  serviceId,
  serviceName,
  currentQuantity,
  onSave,
}: EditContractLineServiceQuantityDialogProps) {
  const { t } = useTranslation('msp/billing');
  const [quantity, setQuantity] = useState<string>(String(currentQuantity));
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Reset state when the dialog opens or the current quantity changes
  useEffect(() => {
    if (isOpen) {
      setQuantity(String(currentQuantity));
      setError(null);
      setIsSaving(false);
    }
  }, [isOpen, currentQuantity]);


  const handleSave = async () => {
    if (isSaving) return;
    setError(null); // Clear previous save errors
    const validatedQuantity = parseInt(quantity, 10);

    // Prevent saving if the quantity hasn't changed
    if (validatedQuantity === currentQuantity) {
        onOpenChange(false); // Just close the dialog
        return;
    }

    setIsSaving(true);
    try {
      await onSave(contractLineId, serviceId, validatedQuantity);
      onOpenChange(false); // Close dialog on successful save
    } catch (err) {
      console.error('Error saving quantity:', err);
      setError(t('editQuantityDialog.errors.saveFailed', {
        defaultValue: 'Failed to update quantity. Please try again.',
      }));
    } finally {
      setIsSaving(false);
    }
  };

  const handleCancel = () => {
    onOpenChange(false);
  };

  // Wrapper function to match the Dialog's onClose signature
  const handleDialogClose = () => {
    onOpenChange(false);
  };

  return (
    <Dialog
      isOpen={isOpen}
      onClose={handleDialogClose}
      id="edit-contract-line-service-quantity-dialog"
      title={t('editQuantityDialog.title', {
        defaultValue: 'Edit quantity for {{serviceName}}',
        serviceName,
      })}
      width="small"
      footer={
        <FormActions
          id="edit-contract-line-service-quantity"
          cancelId="cancel-quantity-button"
          saveId="save-quantity-button"
          mode="edit"
          isSaving={isSaving}
          onCancel={handleCancel}
          form="edit-contract-line-service-quantity-form"
        />
      }
    >
      <Form id="edit-contract-line-service-quantity-form" onSubmit={() => void handleSave()} error={error}>
        <FormField
          label={t('editQuantityDialog.fields.quantity', { defaultValue: 'Quantity' })}
          required
          error={quantity === ''
            ? t('editQuantityDialog.validation.empty', { defaultValue: 'Quantity cannot be empty.' })
            : !/^\d+$/.test(quantity) || parseInt(quantity, 10) <= 0
              ? t('editQuantityDialog.validation.positiveWholeNumber', {
                defaultValue: 'Quantity must be a positive whole number.',
              })
              : null}
        >
          <NumericInput
            id="quantity-input"
            disabled={isSaving}
            maxDecimals={0}
            min={1}
            value={textToNumber(quantity)}
            onChange={(value) => setQuantity(numberToText(value))}
          />
        </FormField>
      </Form>
    </Dialog>
  );
}
