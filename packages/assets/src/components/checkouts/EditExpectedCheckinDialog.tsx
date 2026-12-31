'use client';

import { Form } from '@alga-psa/ui/components/Form';
import { FormField } from '@alga-psa/ui/components/FormField';
import React, { useEffect, useState } from 'react';
import { useSWRConfig } from 'swr';
import { toast } from 'react-hot-toast';
import { toCalendarDateString } from '@alga-psa/core';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { updateAssetCheckoutExpectedCheckin } from '../../actions/assetCheckoutActions';
import { assetActionErrorMessage, isAssetActionError } from '../../actions/assetActionErrors';
import { matchAssetCacheKeys } from '../../lib/assetCacheKeys';
import { expectedCheckinToLocalDate } from './checkoutUiUtils';

export interface EditExpectedCheckinDialogProps {
  id?: string;
  isOpen: boolean;
  onClose: () => void;
  assetId: string;
  checkoutId: string;
  /** The open checkout's current `expected_checkin_at` (ISO string), if any. */
  currentExpectedCheckinAt?: string | null;
  holderSummary?: React.ReactNode;
}

/**
 * Edits the expected check-in date of an open checkout (F028), opened from the holder row.
 * Changing the date re-arms the `asset.checkin_due` trigger (reminder and due fire again for the new date).
 */
export function EditExpectedCheckinDialog({
  id = 'asset-edit-expected-checkin-dialog',
  isOpen,
  onClose,
  assetId,
  checkoutId,
  currentExpectedCheckinAt,
  holderSummary,
}: EditExpectedCheckinDialogProps) {
  const { t } = useTranslation('msp/assets');
  const { mutate } = useSWRConfig();
  const [date, setDate] = useState<Date | undefined>(undefined);
  const [saving, setSaving] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setDate(expectedCheckinToLocalDate(currentExpectedCheckinAt));
    setErrorMessage(null);
  }, [isOpen, currentExpectedCheckinAt]);

  const handleClose = () => {
    if (saving) return;
    onClose();
  };

  const formId = `${id}-form`;

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving) return;
    const expectedCheckinAt = date ? (toCalendarDateString(date) ?? null) : null;
    if (!expectedCheckinAt) {
      setErrorMessage(
        t('assetCheckouts.editExpectedCheckin.errors.dateRequired', {
          defaultValue: 'Choose an expected check-in date.',
        })
      );
      return;
    }

    setSaving(true);
    setErrorMessage(null);
    try {
      const result = await updateAssetCheckoutExpectedCheckin(checkoutId, expectedCheckinAt);
      if (isAssetActionError(result)) {
        const message = assetActionErrorMessage(result);
        setErrorMessage(message);
        toast.error(message);
        return;
      }
      toast.success(
        t('assetCheckouts.editExpectedCheckin.success', {
          defaultValue: 'Expected check-in date updated',
        })
      );
      void mutate(matchAssetCacheKeys([assetId]));
      onClose();
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : t('assetCheckouts.editExpectedCheckin.errors.failed', {
              defaultValue: 'Failed to update the expected check-in date.',
            });
      setErrorMessage(message);
      toast.error(message);
    } finally {
      setSaving(false);
    }
  };

  const footer = (
    <FormActions
      id={id}
      saveId={`${id}-submit`}
      mode="edit"
      isSaving={saving}
      onCancel={handleClose}
      onSave={() => (document.getElementById(formId) as HTMLFormElement | null)?.requestSubmit()}
    />
  );

  return (
    <Dialog width="small"
      id={id}
      isOpen={isOpen}
      onClose={handleClose}
      title={t('assetCheckouts.editExpectedCheckin.title', { defaultValue: 'Edit expected check-in' })}
      allowOverflow
      footer={footer}
    >
      <DialogContent>
        <Form id={formId} onSubmit={handleSubmit}>
          {holderSummary ? (
            <div
              id={`${id}-holder-summary`}
              className="rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-background))] px-3 py-2 text-sm text-[rgb(var(--color-text-700))]"
            >
              {holderSummary}
            </div>
          ) : null}

          <FormField label={t('assetCheckouts.editExpectedCheckin.dateLabel', { defaultValue: 'Expected check-in date' })}>
            <DatePicker
            id={`${id}-date`}
            value={date}
            onChange={(next) => {
              setDate(next);
              setErrorMessage(null);
            }}
            disabled={saving}
          />
          </FormField>

          {errorMessage ? (
            <div
              id={`${id}-error`}
              role="alert"
              className="rounded-md border border-[rgb(var(--badge-error-border))] bg-[rgb(var(--badge-error-bg))] px-3 py-2 text-sm text-[rgb(var(--badge-error-text))]"
            >
              {errorMessage}
            </div>
          ) : null}
        </Form>
      </DialogContent>
    </Dialog>
  );
}
