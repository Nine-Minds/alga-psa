'use client';

import { Form } from '@alga-psa/ui/components/Form';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { FormField } from '@alga-psa/ui/components/FormField';
import React, { useEffect, useState } from 'react';
import { useSWRConfig } from 'swr';
import { toast } from 'react-hot-toast';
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
    if (saving) return;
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
    <FormActions
      id="mark-accepted-dialog"
      form="mark-accepted-dialog-form"
      mode="create"
      cancelId={`${id}-cancel`}
      saveId={`${id}-submit`}
      saveLabel={saving
          ? t('common:actions.saving')
          : t('assetCheckouts.acceptanceControls.markAcceptedSubmit', { defaultValue: 'Mark accepted' })}
      onCancel={handleClose}
      isSaving={saving}

    />
  );

  return (
    <Dialog width="small"
      id={id}
      isOpen={isOpen}
      onClose={handleClose}
      title={t('assetCheckouts.acceptanceControls.markAcceptedTitle', { defaultValue: 'Mark checkout accepted' })}
      footer={footer}
    >
      <DialogContent>
        <Form id="mark-accepted-dialog-form" onSubmit={() => void handleSubmit()}>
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

          <FormField required error={!note.trim() ? t('common:form.missing.enterReason') : null} label={t('assetCheckouts.acceptanceControls.noteLabel', { defaultValue: 'Note' })}>
            <TextArea
            id={`${id}-note`}
            value={note}
            onChange={(event) => setNote(event.target.value)}
            placeholder={t('assetCheckouts.acceptanceControls.notePlaceholder', {
              defaultValue: 'How did the holder accept? For example, verbally on site.',
            })}
            disabled={saving}
            rows={3}
          />
          </FormField>
        </Form>
      </DialogContent>
    </Dialog>
  );
}
