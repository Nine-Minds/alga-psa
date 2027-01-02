'use client';

import React from 'react';
import { Button } from '@alga-psa/ui/components/Button';
import { Dialog, DialogContent, DialogDescription } from '@alga-psa/ui/components/Dialog';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

export type QuoteUnsavedGateAction = 'submit' | 'send';
export type QuoteUnsavedGateStep = 'save' | 'confirmTotal';

export interface QuoteUnsavedChangesDialogProps {
  isOpen: boolean;
  action: QuoteUnsavedGateAction;
  step: QuoteUnsavedGateStep;
  newTotalText: string;
  savedTotalText: string | null;
  storedTotalText: string;
  previewPending: boolean;
  previewFailed: boolean;
  isBusy: boolean;
  isSaveHeld: boolean;
  onConfirm: () => void;
  onClose: () => void;
}

/**
 * Confirmation dialog shown before submitting or sending a draft quote with
 * unsaved edits. Displays the preview total before saving, blocks dismissal
 * while saving or submitting, and pauses on a second step when the stored total
 * returned by the server differs from what was shown.
 */
const QuoteUnsavedChangesDialog: React.FC<QuoteUnsavedChangesDialogProps> = ({
  isOpen,
  action,
  step,
  newTotalText,
  savedTotalText,
  storedTotalText,
  previewPending,
  previewFailed,
  isBusy,
  isSaveHeld,
  onConfirm,
  onClose,
}) => {
  const { t } = useTranslation('msp/quotes');

  const handleClose = () => {
    if (isBusy) return;
    onClose();
  };

  const confirmLabel = step === 'save'
    ? action === 'submit'
      ? t('quoteForm.dialogs.unsaved.saveAndSubmit', { defaultValue: 'Save and submit' })
      : t('quoteForm.dialogs.unsaved.saveAndContinue', { defaultValue: 'Save and continue' })
    : action === 'submit'
      ? t('quoteForm.dialogs.unsaved.submitForApproval', { defaultValue: 'Submit for approval' })
      : t('quoteForm.dialogs.unsaved.continueToSend', { defaultValue: 'Continue to send' });

  const backLabel = step === 'save'
    ? t('quoteForm.dialogs.unsaved.goBack', { defaultValue: 'Go back' })
    : t('quoteForm.dialogs.unsaved.close', { defaultValue: 'Close' });

  return (
    <Dialog
      id="quote-form-unsaved-dialog"
      isOpen={isOpen}
      onClose={handleClose}
      hideCloseButton={isBusy}
      title={t('quoteForm.dialogs.unsaved.title', { defaultValue: 'Save changes first?' })}
      className="max-w-md"
      footer={(
        <FormActions
          id="quote-form-unsaved-dialog"
          mode="edit"
          saveId="quote-form-unsaved-dialog-confirm"
          saveLabel={confirmLabel}
          saveDisabled={isBusy || (step === 'save' && isSaveHeld)}
          onSave={onConfirm}
        >
          <Button
            id="quote-form-unsaved-dialog-back"
            variant="outline"
            onClick={handleClose}
            disabled={isBusy}
          >
            {backLabel}
          </Button>
        </FormActions>
      )}
    >
      <DialogContent>
        {step === 'save' ? (
          <>
            <DialogDescription>
              {action === 'submit'
                ? t('quoteForm.dialogs.unsaved.submitDescription', {
                    defaultValue: 'This quote has unsaved changes. Save them before submitting it for approval.',
                  })
                : t('quoteForm.dialogs.unsaved.sendDescription', {
                    defaultValue: 'This quote has unsaved changes. Save them before sending it to the client.',
                  })}
            </DialogDescription>
            {previewFailed ? (
              <p className="text-sm text-muted-foreground">
                {t('quoteForm.dialogs.unsaved.calculationFailed', {
                  defaultValue: 'The new total could not be calculated. You will see it after saving, before anything is submitted or sent.',
                })}
              </p>
            ) : (
              <div className="space-y-fact rounded-lg border border-border bg-muted/40 p-tile">
                <p
                  id="quote-form-unsaved-dialog-total"
                  className={`text-sm font-semibold text-foreground${previewPending ? ' opacity-60' : ''}`}
                  aria-busy={previewPending}
                >
                  {t('quoteForm.dialogs.unsaved.newTotal', {
                    defaultValue: 'New total: {{amount}}',
                    amount: newTotalText,
                  })}
                </p>
                {savedTotalText && (
                  <p
                    id="quote-form-unsaved-dialog-saved-total"
                    className="text-xs text-muted-foreground"
                  >
                    {t('quoteForm.dialogs.unsaved.savedTotal', {
                      defaultValue: 'Saved total: {{amount}}',
                      amount: savedTotalText,
                    })}
                  </p>
                )}
              </div>
            )}
          </>
        ) : (
          <DialogDescription>
            <span id="quote-form-unsaved-dialog-total">
              {t('quoteForm.dialogs.unsaved.afterSaving', {
                defaultValue: 'Changes saved. The total is now {{amount}}.',
                amount: storedTotalText,
              })}
            </span>
          </DialogDescription>
        )}
      </DialogContent>
    </Dialog>
  );
};

export default QuoteUnsavedChangesDialog;
