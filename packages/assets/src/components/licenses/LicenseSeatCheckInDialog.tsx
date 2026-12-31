'use client';

import { Form } from '@alga-psa/ui/components/Form';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { FormField } from '@alga-psa/ui/components/FormField';
import React, { useState } from 'react';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

export interface LicenseSeatCheckInDialogProps {
  id?: string;
  isOpen: boolean;
  onClose: () => void;
  licenseName: string;
  holderName?: string | null;
  /** Throw to keep the dialog open and show the message (e.g. the engine's "not reassignable" refusal). */
  onConfirm: (note: string | null) => Promise<void>;
}

/**
 * Confirm dialog for returning a license seat. `CheckInDialog` is asset-bound
 * (status and location pickers), so seats use this note-only confirm instead.
 */
export function LicenseSeatCheckInDialog({
  id = 'license-seat-checkin-dialog',
  isOpen,
  onClose,
  licenseName,
  holderName,
  onConfirm,
}: LicenseSeatCheckInDialogProps) {
  const { t } = useTranslation('msp/assets');
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const close = () => {
    if (saving) return;
    setNote('');
    setError(null);
    onClose();
  };

  const submit = async () => {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      await onConfirm(note.trim() || null);
      setNote('');
      onClose();
    } catch (err) {
      setError(
        err instanceof Error && err.message
          ? err.message
          : t('licenses.checkIn.errors.failed', { defaultValue: 'Failed to check in seat.' }),
      );
    } finally {
      setSaving(false);
    }
  };

  const footer = (
    <FormActions
      id="license-seat-check-in-dialog"
      form="license-seat-check-in-dialog-form"
      mode="create"
      cancelId={`${id}-cancel`}
      saveId={`${id}-submit`}
      saveLabel={saving
          ? t('licenses.checkIn.submitting', { defaultValue: 'Checking in...' })
          : t('licenses.checkIn.submit', { defaultValue: 'Check in seat' })}
      onCancel={close}
      isSaving={saving}
    />
  );

  return (
    <Dialog width="small"
      id={id}
      isOpen={isOpen}
      onClose={close}
      title={t('licenses.checkIn.title', { defaultValue: 'Check in seat' })}
      footer={footer}
    >
      <DialogContent>
        <Form id="license-seat-check-in-dialog-form" onSubmit={() => void submit()}>
          <p id={`${id}-summary`} className="text-sm text-[rgb(var(--color-text-700))]">
            {holderName
              ? t('licenses.checkIn.summaryWithHolder', {
                  defaultValue: 'Return the {{license}} seat held by {{holder}}.',
                  license: licenseName,
                  holder: holderName,
                })
              : t('licenses.checkIn.summary', {
                  defaultValue: 'Return a {{license}} seat.',
                  license: licenseName,
                })}
          </p>
          <FormField label={t('licenses.checkIn.noteLabel', { defaultValue: 'Note' })}>
            <TextArea
            id={`${id}-note`}
            value={note}
            onChange={(event) => setNote(event.target.value)}
            placeholder={t('licenses.checkIn.notePlaceholder', { defaultValue: 'Optional return note' })}
            disabled={saving}
            rows={3}
          />
          </FormField>
          {error ? (
            <div
              id={`${id}-error`}
              role="alert"
              className="rounded-md border border-[rgb(var(--badge-error-border))] bg-[rgb(var(--badge-error-bg))] px-3 py-2 text-sm text-[rgb(var(--badge-error-text))]"
            >
              {error}
            </div>
          ) : null}
        </Form>
      </DialogContent>
    </Dialog>
  );
}
