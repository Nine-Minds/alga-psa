'use client';

import { useEffect, useState } from 'react';
import type { EmailConversationCreationOptions } from '@alga-psa/ee-email-conversations';
import type { ConversationCreationFieldsProps } from '@alga-psa/tickets/components/ticket/conversation/emailConversationTypes';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Input } from '@alga-psa/ui/components/Input';
import { Label } from '@alga-psa/ui/components/Label';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { createEmailConversation, getEmailConversationCreation } from '../../../lib/emailConversations/actions';
import { emailErrorKey } from './emailErrorKey';

/** Adds the email kind to New conversation, only where the server says one can be created. */
export default function EmailConversationCreationFields({ id, ticketId, disabled, onChange }: ConversationCreationFieldsProps) {
  const { t } = useTranslation('features/tickets');
  const [options, setOptions] = useState<EmailConversationCreationOptions | null>(null);
  const [kind, setKind] = useState<'internal' | 'email'>('internal');
  const [chosen, setChosen] = useState('');
  const [subject, setSubject] = useState('');

  useEffect(() => {
    let current = true;
    getEmailConversationCreation(ticketId).then((response) => {
      if (current && response.ok) setOptions(response.result);
    }).catch(() => { /* Internal conversations are unaffected when email cannot be checked. */ });
    return () => { current = false; };
  }, [ticketId]);

  const mailboxId = chosen || options?.mailboxes[0]?.mailboxId || '';
  const email = Boolean(options) && kind === 'email';

  useEffect(() => {
    if (!email) {
      onChange(null);
      return;
    }
    const trimmed = subject.trim();
    onChange({
      requestKey: JSON.stringify(['email', mailboxId, trimmed]),
      ready: Boolean(mailboxId && trimmed),
      async create(request) {
        const response = await createEmailConversation(ticketId, { ...request, mailboxId, subject: trimmed });
        return response.ok === false
          ? { ok: false, message: t(emailErrorKey(response.code)) }
          : { ok: true, conversation: response.result };
      },
    });
  }, [email, mailboxId, onChange, subject, t, ticketId]);

  if (!options) return null;
  return (
    <>
      <CustomSelect
        id={`${id}-select`}
        label={t('navigator.email.type')}
        options={[
          { value: 'internal', label: t('navigator.kind.internal') },
          { value: 'email', label: t('navigator.kind.email') },
        ]}
        value={kind}
        onValueChange={(value) => setKind(value === 'email' ? 'email' : 'internal')}
        disabled={disabled}
      />
      {kind === 'email' && (options.mailboxes.length === 0 ? (
        <Alert variant="destructive">
          <AlertDescription>{t('navigator.email.noMailbox')}</AlertDescription>
        </Alert>
      ) : (
        <>
          <CustomSelect
            id={`${id}-mailbox`}
            label={t('navigator.email.mailbox')}
            options={options.mailboxes.map((mailbox) => ({
              value: mailbox.mailboxId,
              label: mailbox.displayName ? `${mailbox.displayName} <${mailbox.address}>` : mailbox.address,
            }))}
            value={mailboxId}
            onValueChange={setChosen}
            disabled={disabled}
          />
          <div className="space-y-label">
            <Label htmlFor={`${id}-subject`}>{t('navigator.email.subject')}</Label>
            <Input id={`${id}-subject`} value={subject} disabled={disabled}
              onChange={(event) => setSubject(event.target.value)} />
          </div>
        </>
      ))}
    </>
  );
}
