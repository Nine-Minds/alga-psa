'use client';

import React, { useEffect, useState } from 'react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { Input } from '@alga-psa/ui/components/Input';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Dialog, DialogDescription } from '@alga-psa/ui/components/Dialog';
import { Form } from '@alga-psa/ui/components/Form';
import { FormField } from '@alga-psa/ui/components/FormField';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import {
  buildSenderOptions,
  DEFAULT_SENDER_SELECTION,
  senderIdForSend,
  type SelectableSender,
} from '@alga-psa/email/senderSelection';
import { QuoteSendRecipientsField, type QuoteRecipient } from './QuoteSendRecipientsField';

export interface QuoteSendDialogPayload {
  email_addresses?: string[];
  message?: string;
  senderId?: string;
}

interface QuoteSendDialogProps {
  /** Stable prefix for the dialog and its control IDs (e.g. `quote-send`). */
  idPrefix: string;
  isOpen: boolean;
  /** Client whose active contacts the recipient picker loads. */
  clientId: string | null | undefined;
  isSending: boolean;
  onClose: () => void;
  onConfirm: (payload: QuoteSendDialogPayload) => void;
  /** Senders offered in the From selector. The selector only appears when there is a real choice. */
  senders?: SelectableSender[];
  /** Address shown for the default sender option. */
  effectiveSenderAddress?: string;
  /** Currently selected sender id (or DEFAULT_SENDER_SELECTION). */
  senderId?: string;
  onSenderChange?: (senderId: string) => void;
}

/**
 * The single send dialog used by the quote list and the read-only quote detail.
 * It owns the draft fields and the recipient merge; the parent keeps the
 * `sendQuote` call, permission/status handling, notices, and refresh behavior.
 */
export function QuoteSendDialog({
  idPrefix,
  isOpen,
  clientId,
  isSending,
  onClose,
  onConfirm,
  senders = [],
  effectiveSenderAddress = '',
  senderId,
  onSenderChange,
}: QuoteSendDialogProps): React.JSX.Element {
  const { t } = useTranslation('msp/quotes');
  const [recipients, setRecipients] = useState<QuoteRecipient[]>([]);
  const [additionalEmails, setAdditionalEmails] = useState('');
  const [message, setMessage] = useState('');

  // A closed dialog is a finished draft: never let one quote's selections or
  // message surface when the next send opens. A failed send leaves the dialog
  // open and keeps the operator's selections.
  useEffect(() => {
    if (isOpen) return;
    setRecipients([]);
    setAdditionalEmails('');
    setMessage('');
  }, [isOpen]);

  // A different client means a different recipient universe; drop anything
  // drafted for the previous quote.
  useEffect(() => {
    setRecipients([]);
    setAdditionalEmails('');
    setMessage('');
  }, [clientId]);

  const handleConfirm = () => {
    if (isSending) return;
    const typedEmails = additionalEmails
      .split(',')
      .map((email) => email.trim())
      .filter((email) => email.length > 0);
    // Picked recipients win on a case-insensitive collision, and the first
    // spelling/order is preserved.
    const seen = new Set<string>();
    const combined: string[] = [];
    for (const email of [...recipients.map((recipient) => recipient.email), ...typedEmails]) {
      const normalized = email.trim();
      const key = normalized.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      combined.push(normalized);
    }

    const payload: QuoteSendDialogPayload = {
      email_addresses: combined.length > 0 ? combined : undefined,
      message: message.trim() || undefined,
    };
    // Only surface a sender override when one was actually chosen, so the
    // default path keeps the server-side routing decision.
    const resolvedSenderId = senderIdForSend(senderId);
    if (resolvedSenderId) {
      payload.senderId = resolvedSenderId;
    }

    onConfirm(payload);
  };

  return (
    <Dialog
      id={`${idPrefix}-dialog`}
      isOpen={isOpen}
      onClose={onClose}
      title={t('quoteForm.dialogs.send.title', { defaultValue: 'Send quote to client' })}
      footer={
        <FormActions
          id="quote-send"
          cancelId={`${idPrefix}-cancel`}
          saveId={`${idPrefix}-confirm`}
          mode="create"
          saveLabel={t('quoteForm.actions.sendQuote', { defaultValue: 'Send quote' })}
          isSaving={isSending}
          onCancel={onClose}
          form="quote-send-form"
        />
      }
    >
      <Form id="quote-send-form" onSubmit={() => void handleConfirm()}>
        <DialogDescription>
          {t('quoteForm.dialogs.send.description', {
            defaultValue:
              'This will email the quote to the client\'s billing contacts and change its status to "Sent".',
          })}
        </DialogDescription>
        {senders.length > 1 && onSenderChange && (
          <FormField label={t('quoteForm.dialogs.send.from', { defaultValue: 'From' })}>
            <CustomSelect
              id={`${idPrefix}-sender`}
              value={senderId ?? DEFAULT_SENDER_SELECTION}
              onValueChange={onSenderChange}
              options={buildSenderOptions(
                senders,
                effectiveSenderAddress,
                t('quoteForm.dialogs.send.useDefault', { defaultValue: 'Use default sender' })
              )}
              disabled={isSending}
            />
          </FormField>
        )}
        <FormField label={t('quoteForm.fields.recipients', { defaultValue: 'Recipients' })}>
          <QuoteSendRecipientsField
            id={`${idPrefix}-recipients`}
            clientId={clientId}
            value={recipients}
            onChange={setRecipients}
            disabled={isSending}
          />
        </FormField>
        <FormField
          label={t('quoteForm.fields.additionalEmails', {
            defaultValue: 'Additional email addresses (comma-separated)',
          })}
        >
          <Input
            id={`${idPrefix}-additional-emails`}
            value={additionalEmails}
            onChange={(event) => setAdditionalEmails(event.target.value)}
            placeholder={t('quoteForm.placeholders.additionalEmails', {
              defaultValue: 'email@example.com, another@example.com',
            })}
            disabled={isSending}
          />
        </FormField>
        <FormField label={t('quoteForm.fields.messageOptional', { defaultValue: 'Message' })}>
          <TextArea
            id={`${idPrefix}-message`}
            value={message}
            onChange={(event) => setMessage(event.target.value)}
            rows={3}
            placeholder={t('quoteForm.placeholders.message', {
              defaultValue: 'Add a personal note for the client...',
            })}
            disabled={isSending}
          />
        </FormField>
      </Form>
    </Dialog>
  );
}
