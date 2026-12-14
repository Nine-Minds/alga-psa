'use client';

import React, { useEffect, useState } from 'react';
import { useSWRConfig } from 'swr';
import { toast } from 'react-hot-toast';
import { toCalendarDateString } from '@alga-psa/core';
import { Button } from '@alga-psa/ui/components/Button';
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
    <div className="flex justify-end gap-2">
      <Button id={`${id}-cancel`} type="button" variant="ghost" disabled={saving} onClick={handleClose}>
        {t('common.actions.cancel', { defaultValue: 'Cancel' })}
      </Button>
      <Button
        id={`${id}-submit`}
        type="button"
        disabled={saving}
        onClick={() => (document.getElementById(formId) as HTMLFormElement | null)?.requestSubmit()}
      >
        {saving
          ? t('assetCheckouts.editExpectedCheckin.submitting', { defaultValue: 'Saving...' })
          : t('assetCheckouts.editExpectedCheckin.submit', { defaultValue: 'Save' })}
      </Button>
    </div>
  );

  return (
    <Dialog
      id={id}
      isOpen={isOpen}
      onClose={handleClose}
      title={t('assetCheckouts.editExpectedCheckin.title', { defaultValue: 'Edit expected check-in' })}
      className="max-w-md"
      allowOverflow
      footer={footer}
    >
      <DialogContent>
        <form id={formId} onSubmit={handleSubmit} className="mt-2 space-y-4">
          {holderSummary ? (
            <div
              id={`${id}-holder-summary`}
              className="rounded-md border border-[rgb(var(--color-border-200))] bg-[rgb(var(--color-background))] px-3 py-2 text-sm text-[rgb(var(--color-text-700))]"
            >
              {holderSummary}
            </div>
          ) : null}

          <DatePicker
            id={`${id}-date`}
            label={t('assetCheckouts.editExpectedCheckin.dateLabel', { defaultValue: 'Expected check-in date' })}
            value={date}
            onChange={(next) => {
              setDate(next);
              setErrorMessage(null);
            }}
            disabled={saving}
          />

          {errorMessage ? (
            <div
              id={`${id}-error`}
              role="alert"
              className="rounded-md border border-[rgb(var(--badge-error-border))] bg-[rgb(var(--badge-error-bg))] px-3 py-2 text-sm text-[rgb(var(--badge-error-text))]"
            >
              {errorMessage}
            </div>
          ) : null}
        </form>
      </DialogContent>
    </Dialog>
  );
}
