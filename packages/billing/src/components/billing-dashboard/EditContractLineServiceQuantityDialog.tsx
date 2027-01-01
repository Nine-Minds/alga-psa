'use client'

import React, { useState, useEffect } from 'react';
import {
  Dialog,
  DialogContent,
  DialogFooter
} from '@alga-psa/ui/components/Dialog';
import { Button } from '@alga-psa/ui/components/Button';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { numberToText, textToNumber } from '@alga-psa/ui/lib/numberText';
import { Label } from '@alga-psa/ui/components/Label';
import LoadingIndicator from '@alga-psa/ui/components/LoadingIndicator';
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
  const [validationError, setValidationError] = useState<string | null>(null);

  // Reset state when the dialog opens or the current quantity changes
  useEffect(() => {
    if (isOpen) {
      setQuantity(String(currentQuantity));
      setError(null);
      setValidationError(null);
      setIsSaving(false);
    }
  }, [isOpen, currentQuantity]);

  const handleInputChange = (number: number | undefined) => {
    const value = numberToText(number);
    setQuantity(value);
    // Basic validation on change
    if (value === '') {
        setValidationError(t('editQuantityDialog.validation.empty', { defaultValue: 'Quantity cannot be empty.' }));
    } else if (!/^\d+$/.test(value) || parseInt(value, 10) <= 0) {
        setValidationError(t('editQuantityDialog.validation.positiveWholeNumber', {
          defaultValue: 'Quantity must be a positive whole number.',
        }));
    } else {
        setValidationError(null);
    }
  };

  const validateQuantity = (value: string): number | null => {
    if (value === '') {
      setValidationError(t('editQuantityDialog.validation.empty', { defaultValue: 'Quantity cannot be empty.' }));
      return null;
    }
    const num = parseInt(value, 10);
    if (isNaN(num) || !Number.isInteger(num) || num <= 0) {
      setValidationError(t('editQuantityDialog.validation.positiveWholeNumber', {
        defaultValue: 'Quantity must be a positive whole number.',
      }));
      return null;
    }
    setValidationError(null);
    return num;
  };

  const handleSave = async () => {
    setError(null); // Clear previous save errors
    const validatedQuantity = validateQuantity(quantity);

    if (validatedQuantity === null) {
      return; // Validation failed
    }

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
      className="sm:max-w-[425px]" 
      title={t('editQuantityDialog.title', {
        defaultValue: 'Edit quantity for {{serviceName}}',
        serviceName,
      })}
    >
      <DialogContent>
        <div className="grid gap-block">
          <div className="grid grid-cols-4 items-center gap-block">
            <Label htmlFor="quantity-input" className="text-right">
              {t('editQuantityDialog.fields.quantity', { defaultValue: 'Quantity' })}
            </Label>
            <NumericInput
              id="quantity-input"
              className={`col-span-3 ${validationError ? 'border-red-500' : ''}`}
              disabled={isSaving}
              maxDecimals={0}
              min={1}
              value={textToNumber(quantity)}
              onChange={handleInputChange}
            />
          </div>
          {validationError && (
            <div className="col-span-4 text-red-600 text-sm text-right -mt-head">
              {validationError}
            </div>
          )}
          {error && (
            <div className="col-span-4 text-red-600 text-sm text-center p-inset bg-red-100 rounded">
              {error}
            </div>
          )}
        </div>
        <DialogFooter>
          {/* DialogClose removed, Button onClick handles closing via onOpenChange -> onClose */}
          <Button
            id="cancel-quantity-button"
            type="button"
            variant="outline"
            onClick={handleCancel} // This calls onOpenChange(false) which is passed as onClose
            disabled={isSaving}
          >
            {t('editQuantityDialog.actions.cancel', { defaultValue: 'Cancel' })}
          </Button>
          <Button
            id="save-quantity-button"
            type="button"
            onClick={handleSave}
            disabled={isSaving || !!validationError || quantity === String(currentQuantity)}
          >
            {isSaving ? (
              <>
                <LoadingIndicator
                  spinnerProps={{ size: "button", variant: "inverted" }}
                  textClassName=""
                  text={t('common:actions.saving')}
                />
              </>
            ) : (
              t('editQuantityDialog.actions.saveQuantity', { defaultValue: 'Save quantity' })
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
