'use client';

import React, { useState } from 'react';
import { Minus, Plus } from 'lucide-react';
import { Button } from '@alga-psa/ui/components/Button';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { Input } from '@alga-psa/ui/components/Input';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { Form } from '@alga-psa/ui/components/Form';
import { FormField } from '@alga-psa/ui/components/FormField';
import { getErrorMessage, handleError, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

export default function TicketChargeEditDialog({
  id, quantity, description, quantityLocked = false, onClose, onSave,
}: {
  id: string;
  quantity: number;
  description: string | null | undefined;
  quantityLocked?: boolean;
  onClose: () => void;
  onSave: (input: { quantity: number; description: string }) => Promise<unknown>;
}) {
  const { t } = useTranslation('features/tickets');
  const [value, setValue] = useState<number | undefined>(quantity);
  const [text, setText] = useState(description ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const valid = value !== undefined && value >= 1 && value <= 2147483647;
  const save = async () => {
      if (!valid || saving) return;
    setSaving(true);
    setError(null);
    try {
      const result = await onSave({ quantity: value, description: text });
      if (isActionMessageError(result) || isActionPermissionError(result)) {
        setError(getErrorMessage(result));
        return;
      }
      onClose();
    } catch (cause) {
      handleError(cause, t('chargeEdit.errors.save'));
      setError(t('chargeEdit.errors.save'));
    } finally {
      setSaving(false);
    }
  };
  return (
    <Dialog
      id={id}
      isOpen
      onClose={() => { if (!saving) onClose(); }}
      title={t('chargeEdit.title')}
            width="small"
      footer={
        <FormActions
          id={id}
          cancelId={`${id}-cancel-button`}
          saveId={`${id}-save-button`}
          mode="edit"
          isSaving={saving}
          onCancel={onClose}
          form={`${id}-form`}
        />
      }
    >
      <Form id={`${id}-form`} onSubmit={() => void save()} error={error}>
        <FormField
          label={t('fixedFeeServices.quantity')}
          required
          error={!valid ? t('common:form.missing.enterQuantity', { defaultValue: 'Enter a quantity.' }) : null}
        >
          <div className="space-y-head">
            <div className="flex items-center gap-toolbar">
              <Button id={`${id}-decrease-button`} type="button" variant="outline" disabled={saving || quantityLocked || !valid || value <= 1}
                aria-label={t('fixedFeeServices.decreaseQuantity')} onClick={() => setValue((value ?? 1) - 1)}><Minus className="h-4 w-4" /></Button>
              <NumericInput id={`${id}-quantity-input`} maxDecimals={0} min={1} max={2147483647} value={value}
                disabled={saving || quantityLocked} onChange={setValue} />
              <Button id={`${id}-increase-button`} type="button" variant="outline" disabled={saving || quantityLocked || !valid || value >= 2147483647}
                aria-label={t('fixedFeeServices.increaseQuantity')} onClick={() => setValue((value ?? 0) + 1)}><Plus className="h-4 w-4" /></Button>
            </div>
            {quantityLocked && (
              <p className="text-xs text-muted-foreground">
                {t('chargeEdit.errors.serialized') }
              </p>
            )}
          </div>
        </FormField>
        <FormField label={t('fixedFeeServices.description')}>
          <Input id={`${id}-description-input`} value={text} maxLength={2000} disabled={saving} onChange={(event) => setText(event.target.value)} />
        </FormField>
      </Form>
    </Dialog>
  );
}
