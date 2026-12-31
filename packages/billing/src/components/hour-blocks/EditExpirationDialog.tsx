'use client';

import { useRef, useState } from 'react';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import { Form } from '@alga-psa/ui/components/Form';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { FormField } from '@alga-psa/ui/components/FormField';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { toCalendarDateString, toCalendarDisplayDate } from '@alga-psa/core';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { toast } from 'react-hot-toast';
import type { IHourBlock } from '@alga-psa/types';
import { updateHourBlockExpiration } from '@alga-psa/billing/actions/hourBlockActions';

interface EditExpirationDialogProps {
  block: IHourBlock | null;
  onClose: () => void;
  onChanged: () => void;
}

export default function EditExpirationDialog({ block, onClose, onChanged }: EditExpirationDialogProps) {
  const { t } = useTranslation('msp/hour-blocks');

  const [value, setValue] = useState<Date | undefined>(block?.expiration_date ? toCalendarDisplayDate(block.expiration_date) ?? undefined : undefined);
  const [error, setError] = useState<string | null>(null);
  const saving = useRef(false);
  const [submitting, setSubmitting] = useState(false);

  // Reset when a different block opens the dialog.
  const [syncedKey, setSyncedKey] = useState<string | null>(null);
  if (block && block.block_id !== syncedKey) {
    setSyncedKey(block.block_id);
    setValue(block.expiration_date ? toCalendarDisplayDate(block.expiration_date) ?? undefined : undefined);
    setError(null);
  }

  const handleSubmit = async () => {
    if (!block || saving.current) return;
    saving.current = true;
    setSubmitting(true);
    setError(null);
    try {
      const result = await updateHourBlockExpiration(block.block_id, value ? toCalendarDateString(value) : null);
      if (isActionMessageError(result) || isActionPermissionError(result)) {
        setError(getErrorMessage(result));
        return;
      }
      toast.success(t('expiration.saved', { defaultValue: 'Expiration updated.' }));
      onChanged();
      onClose();
    } catch (err) {
      console.error('Failed to update hour block expiration:', err);
      setError(t('expiration.error', { defaultValue: 'Could not update the expiration.' }));
    } finally {
      saving.current = false;
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      isOpen={Boolean(block)}
      onClose={onClose}
      title={t('expiration.title', { defaultValue: 'Edit expiration' })}
      id="edit-hour-block-expiration-dialog"
      data-automation-id="edit-hour-block-expiration-dialog"
      footer={
        <FormActions
          id="edit-hour-block-expiration"
          cancelId="hb-cancel"
          saveId="hb-expiration-submit"
          mode="edit"
          isSaving={submitting}
          onCancel={onClose}
          form="edit-hour-block-expiration-form"
        />
      }
    >
      <Form id="edit-hour-block-expiration-form" onSubmit={() => void handleSubmit()} error={error}>
        <FormField label={t('expiration.label', { defaultValue: 'Expiration date' })}>
          <DatePicker
            id="hb-expiration-value"
            clearable
            value={value}
            onChange={setValue}
            placeholder={t('expiration.clear', { defaultValue: 'No expiration' })}
          />
        </FormField>
      </Form>
    </Dialog>
  );
}
