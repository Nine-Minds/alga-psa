'use client';

import React, { useState } from 'react';
import { Button } from '@alga-psa/ui/components/Button';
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
    <div className="flex justify-end gap-toolbar">
      <Button id={`${id}-cancel`} type="button" variant="ghost" disabled={saving} onClick={close}>
        {t('licenses.actions.cancel', { defaultValue: 'Cancel' })}
      </Button>
      <Button id={`${id}-submit`} type="button" disabled={saving} onClick={() => void submit()}>
        {saving
          ? t('licenses.checkIn.submitting', { defaultValue: 'Checking in...' })
          : t('licenses.checkIn.submit', { defaultValue: 'Check in seat' })}
      </Button>
    </div>
  );

  return (
    <Dialog
      id={id}
      isOpen={isOpen}
      onClose={close}
      title={t('licenses.checkIn.title', { defaultValue: 'Check in seat' })}
      className="max-w-md"
      footer={footer}
    >
      <DialogContent>
        <div className="mt-2 space-y-field">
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
          <TextArea
            id={`${id}-note`}
            label={t('licenses.checkIn.noteLabel', { defaultValue: 'Note' })}
            value={note}
            onChange={(event) => setNote(event.target.value)}
            placeholder={t('licenses.checkIn.notePlaceholder', { defaultValue: 'Optional return note' })}
            disabled={saving}
            rows={3}
          />
          {error ? (
            <div
              id={`${id}-error`}
              role="alert"
              className="rounded-md border border-[rgb(var(--badge-error-border))] bg-[rgb(var(--badge-error-bg))] px-3 py-2 text-sm text-[rgb(var(--badge-error-text))]"
            >
              {error}
            </div>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}
