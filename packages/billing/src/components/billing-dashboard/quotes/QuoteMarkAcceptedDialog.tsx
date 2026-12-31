'use client';

import React from 'react';
import { Dialog, DialogDescription } from '@alga-psa/ui/components/Dialog';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { Form } from '@alga-psa/ui/components/Form';
import { FormField } from '@alga-psa/ui/components/FormField';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

interface QuoteMarkAcceptedDialogProps {
  isOpen: boolean;
  isWorking: boolean;
  note: string;
  onNoteChange: (note: string) => void;
  onConfirm: () => void;
  onClose: () => void;
}

/**
 * MSP-side "Mark as accepted" confirmation for a sent quote (client accepted outside the
 * portal). Records who/when server-side; the optional note is kept on the activity.
 */
const QuoteMarkAcceptedDialog: React.FC<QuoteMarkAcceptedDialogProps> = ({
  isOpen,
  isWorking,
  note,
  onNoteChange,
  onConfirm,
  onClose,
}) => {
  const { t } = useTranslation('msp/quotes');

  return (
    <Dialog
      id="quote-mark-accepted-dialog"
      isOpen={isOpen}
      onClose={onClose}
      title={t('quoteForm.dialogs.markAccepted.title', { defaultValue: 'Mark quote as accepted' })}
      footer={
        <FormActions
          id="quote-mark-accepted"
          saveId="quote-mark-accepted-confirm"
          mode="create"
          saveLabel={t('common.actions.markAccepted', { defaultValue: 'Mark as accepted' })}
          isSaving={isWorking}
          onCancel={onClose}
          form="quote-mark-accepted-form"
        />
      }
    >
      <Form id="quote-mark-accepted-form" onSubmit={() => { if (isWorking) return; void onConfirm(); }}>
        <DialogDescription>
          {t('quoteForm.dialogs.markAccepted.description', {
            defaultValue: 'Record that the client accepted this quote outside the client portal (for example by phone or email). The quote moves to Accepted and can be converted like any accepted quote. Your name and the time are recorded.',
          })}
        </DialogDescription>
        <FormField label={t('quoteForm.dialogs.markAccepted.note', { defaultValue: 'Note' })}>
          <TextArea
            id="quote-mark-accepted-note"
            value={note}
            onChange={(event) => onNoteChange(event.target.value)}
            rows={3}
            placeholder={t('quoteForm.dialogs.markAccepted.notePlaceholder', {
              defaultValue: 'For example: Accepted by email on the 3rd',
            })}
          />
        </FormField>
      </Form>
    </Dialog>
  );
};

export default QuoteMarkAcceptedDialog;
