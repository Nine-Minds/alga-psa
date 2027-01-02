'use client';

import React, { useState } from 'react';
import { Minus, Plus } from 'lucide-react';
import { Button } from '@alga-psa/ui/components/Button';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { Input } from '@alga-psa/ui/components/Input';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { Label } from '@alga-psa/ui/components/Label';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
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
  const save = async (event: React.FormEvent) => {
    event.preventDefault();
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
    <Dialog id={id} isOpen onClose={() => { if (!saving) onClose(); }} title={t('chargeEdit.title')} className="max-w-md"
      footer={<FormActions
        id={id}
        cancelId={`${id}-cancel-button`}
        saveId={`${id}-save-button`}
        mode="edit"
        isSaving={saving}
        saveDisabled={!valid}
        onCancel={onClose}
        onSave={() => {
          const form = document.getElementById(`${id}-form`);
          if (form instanceof HTMLFormElement) form.requestSubmit();
        }}
      />}>
      <DialogContent>
        <form id={`${id}-form`} onSubmit={(event) => void save(event)} className="space-y-field">
          <Label htmlFor={`${id}-quantity-input`}>{t('fixedFeeServices.quantity')}</Label>
          <div className="flex items-center gap-toolbar">
            <Button id={`${id}-decrease-button`} type="button" variant="outline" size="icon" disabled={saving || quantityLocked || !valid || value <= 1}
              aria-label={t('fixedFeeServices.decreaseQuantity')} onClick={() => setValue((value ?? 1) - 1)}><Minus className="h-4 w-4" /></Button>
            <NumericInput id={`${id}-quantity-input`} maxDecimals={0} min={1} max={2147483647} required value={value}
              disabled={saving || quantityLocked} onChange={setValue} />
            <Button id={`${id}-increase-button`} type="button" variant="outline" size="icon" disabled={saving || quantityLocked || !valid || value >= 2147483647}
              aria-label={t('fixedFeeServices.increaseQuantity')} onClick={() => setValue((value ?? 0) + 1)}><Plus className="h-4 w-4" /></Button>
          </div>
          {quantityLocked && <p className="text-sm text-[rgb(var(--color-text-500))]">{t('chargeEdit.errors.serialized')}</p>}
          <Label htmlFor={`${id}-description-input`}>{t('fixedFeeServices.description')}</Label>
          <Input id={`${id}-description-input`} value={text} maxLength={2000} disabled={saving} onChange={(event) => setText(event.target.value)} />
          {error && <p role="alert" className="text-sm text-[rgb(var(--badge-error-text))]">{error}</p>}
        </form>
      </DialogContent>
    </Dialog>
  );
}
