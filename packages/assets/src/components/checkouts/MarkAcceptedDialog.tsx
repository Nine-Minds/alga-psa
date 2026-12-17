'use client';

import React, { useEffect, useState } from 'react';
import { useSWRConfig } from 'swr';
import { toast } from 'react-hot-toast';
import { Button } from '@alga-psa/ui/components/Button';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { markAssetCheckoutAccepted } from '../../actions/assetCheckoutActions';
import { assetActionErrorMessage, isAssetActionError } from '../../actions/assetActionErrors';
import { matchAssetCacheKeys } from '../../lib/assetCacheKeys';

export interface MarkAcceptedDialogProps {
  id?: string;
  isOpen: boolean;
  onClose: () => void;
  assetId: string;
  checkoutId: string;
  /** Holder display name (never an id). */
  holderName?: string | null;
}

/**
 * S31 / F035: the MSP records that the holder accepted outside the app. A note is required; the acting
 * user is saved as the signer by the server action.
 */
export function MarkAcceptedDialog({
  id = 'asset-mark-accepted-dialog',
  isOpen,
  onClose,
  assetId,
  checkoutId,
  holderName,
}: MarkAcceptedDialogProps) {
  const { t } = useTranslation('msp/assets');
  const { mutate } = useSWRConfig();
  const [note, setNote] = useState('');
  const [saving, setSaving] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setNote('');
    setErrorMessage(null);
  }, [isOpen]);

  const handleClose = () => {
    if (saving) return;
    onClose();
  };

  const handleSubmit = async () => {
    const trimmed = note.trim();
    if (!trimmed) {
      setErrorMessage(
        t('assetCheckouts.acceptanceControls.noteRequired', {
          defaultValue: 'Enter a note explaining how the holder accepted.',
        })
      );
      return;
    }
    setSaving(true);
    setErrorMessage(null);
    try {
      const result = await markAssetCheckoutAccepted(checkoutId, trimmed);
      if (isAssetActionError(result)) {
        const message = assetActionErrorMessage(result);
        setErrorMessage(message);
        toast.error(message);
        return;
      }
      toast.success(
        t('assetCheckouts.acceptanceControls.markAcceptedSuccess', { defaultValue: 'Checkout marked accepted' })
      );
      void mutate(matchAssetCacheKeys([assetId]));
      onClose();
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : t('assetCheckouts.acceptanceControls.markAcceptedFailed', {
              defaultValue: 'Failed to mark the checkout accepted.',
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
      <Button id={`${id}-submit`} type="button" disabled={saving || !note.trim()} onClick={() => void handleSubmit()}>
        {saving
          ? t('assetCheckouts.acceptanceControls.markAcceptedSubmitting', { defaultValue: 'Saving...' })
          : t('assetCheckouts.acceptanceControls.markAcceptedSubmit', { defaultValue: 'Mark accepted' })}
      </Button>
    </div>
  );

  return (
    <Dialog
      id={id}
      isOpen={isOpen}
      onClose={handleClose}
      title={t('assetCheckouts.acceptanceControls.markAcceptedTitle', { defaultValue: 'Mark checkout accepted' })}
      className="max-w-md"
      footer={footer}
    >
      <DialogContent>
        <div className="mt-2 space-y-4">
          <p id={`${id}-description`} className="text-sm text-[rgb(var(--color-text-700))]">
            {t('assetCheckouts.acceptanceControls.markAcceptedDescription', {
              defaultValue:
                'Record that {{name}} accepted this checkout outside the app. Your name and the note are saved with the decision.',
              name: holderName ?? t('assetCheckouts.holderRow.heldBy', { defaultValue: 'Held by' }),
            })}
          </p>

          {errorMessage ? (
            <div
              id={`${id}-error`}
              role="alert"
              className="rounded-md border border-[rgb(var(--badge-error-border))] bg-[rgb(var(--badge-error-bg))] px-3 py-2 text-sm text-[rgb(var(--badge-error-text))]"
            >
              {errorMessage}
            </div>
          ) : null}

          <TextArea
            id={`${id}-note`}
            label={t('assetCheckouts.acceptanceControls.noteLabel', { defaultValue: 'Note' })}
            value={note}
            onChange={(event) => setNote(event.target.value)}
            placeholder={t('assetCheckouts.acceptanceControls.notePlaceholder', {
              defaultValue: 'How did the holder accept? For example, verbally on site.',
            })}
            disabled={saving}
            rows={3}
          />
        </div>
      </DialogContent>
    </Dialog>
  );
}
