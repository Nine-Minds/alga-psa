'use client';

import { useRef, useState } from 'react';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { numberToText, textToNumber } from '@alga-psa/ui/lib/numberText';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { Form } from '@alga-psa/ui/components/Form';
import { FormField } from '@alga-psa/ui/components/FormField';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { toast } from 'react-hot-toast';
import type { IHourBlock } from '@alga-psa/types';
import { adjustHourBlockRemaining } from '@alga-psa/billing/actions/hourBlockActions';
import { HOURS_FORMAT } from './hoursFormat';

interface AdjustHourBlockDialogProps {
  block: IHourBlock | null;
  onClose: () => void;
  onChanged: () => void;
}

export default function AdjustHourBlockDialog({ block, onClose, onChanged }: AdjustHourBlockDialogProps) {
  const { t } = useTranslation('msp/hour-blocks');
  const { formatNumber } = useFormatters();

  const [deltaHours, setDeltaHours] = useState<string>('');
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const saving = useRef(false);
  const [submitting, setSubmitting] = useState(false);

  const currentRemainingHours = block ? Number(block.remaining_minutes) / 60 : 0;

  const handleSubmit = async () => {
    if (!block) return;
    const deltaMinutes = Math.round(Number(deltaHours) * 60);

    if (saving.current) return;
    saving.current = true;
    setSubmitting(true);
    setError(null);
    try {
      const result = await adjustHourBlockRemaining(block.block_id, deltaMinutes, reason.trim());
      if (isActionMessageError(result) || isActionPermissionError(result)) {
        setError(getErrorMessage(result));
        return;
      }
      toast.success(t('adjust.adjusted', { defaultValue: 'Hour block adjusted.' }));
      setDeltaHours('');
      setReason('');
      onChanged();
      onClose();
    } catch (err) {
      console.error('Failed to adjust hour block:', err);
      setError(t('adjust.error', { defaultValue: 'Could not adjust the hour block.' }));
    } finally {
      saving.current = false;
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      isOpen={Boolean(block)}
      onClose={onClose}
      title={t('adjust.title', { defaultValue: 'Adjust remaining hours' })}
      id="adjust-hour-block-dialog"
      data-automation-id="adjust-hour-block-dialog"
      footer={
        <FormActions
          id="adjust-hour-block"
          cancelId="hb-cancel"
          saveId="hb-adjust-submit"
          mode="create"
          saveLabel={t('adjust.submit', { defaultValue: 'Adjust' })}
          isSaving={submitting}
          onCancel={onClose}
          form="adjust-hour-block-form"
        />
      }
    >
      <Form id="adjust-hour-block-form" onSubmit={() => void handleSubmit()} error={error}>
        {block && (
          <p className="text-sm text-[rgb(var(--color-text-500))]">
            {t('adjust.currentRemaining', { hours: formatNumber(currentRemainingHours, HOURS_FORMAT), defaultValue: 'Currently {{hours}} hrs remaining' })}
          </p>
        )}
        <FormField
          label={t('adjust.deltaLabel', { defaultValue: 'Change in hours (positive adds, negative removes)' })}
          required
          error={(!Number.isFinite(Math.round(Number(deltaHours) * 60)) || Math.round(Number(deltaHours) * 60) === 0)
            ? t('adjust.deltaRequired', { defaultValue: 'Enter a non-zero change in hours.' })
            : null}
        >
          <NumericInput
            id="hb-adjust-delta"
            step={0.5}
            value={textToNumber(deltaHours)}
            onChange={(value) => setDeltaHours(numberToText(value))}
          />
        </FormField>
        <FormField
          label={t('adjust.reasonLabel', { defaultValue: 'Reason' })}
          required
          error={!reason.trim() ? t('adjust.reasonRequired', { defaultValue: 'A reason is required.' }) : null}
        >
          <TextArea id="hb-adjust-reason" value={reason} onChange={(e) => setReason(e.target.value)} rows={2} placeholder={t('adjust.reasonPlaceholder', { defaultValue: 'Required' })} />
        </FormField>
      </Form>
    </Dialog>
  );
}
