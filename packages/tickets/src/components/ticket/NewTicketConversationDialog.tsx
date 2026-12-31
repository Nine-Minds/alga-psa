'use client';

import { useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { CONVERSATION_NAME_MAX_CHARACTERS, type ConversationAudience } from '@alga-psa/conversations';
import { generateUUID } from '@alga-psa/core';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Dialog } from '@alga-psa/ui/components/Dialog';
import { Input } from '@alga-psa/ui/components/Input';
import { Form } from '@alga-psa/ui/components/Form';
import { FormField } from '@alga-psa/ui/components/FormField';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { type FormHandle } from '@alga-psa/ui/components/Form';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { TicketNamedConversationMethods } from '../../lib/ticketDataSource';

interface Props {
  id: string;
  ticketId: string;
  audiences: { value: ConversationAudience; label: string }[];
  createConversation: TicketNamedConversationMethods['createTicketConversation'];
  onClose: () => void;
  onCreated: (conversationId: string) => void;
}

export function NewTicketConversationDialog({ id, ticketId, audiences, createConversation, onClose, onCreated }: Props) {
  const { t } = useTranslation(['features/tickets', 'common']);
  const [name, setName] = useState('');
  const [audience, setAudience] = useState(audiences.find(({ value }) => value === 'organization_private')?.value ?? audiences[0].value);
  const [error, setError] = useState<'name' | 'create' | null>(null);
  const [submitting, setSubmitting] = useState(false);
    const trimmed = name.trim();
    const nameInvalid = !trimmed || [...trimmed].length > CONVERSATION_NAME_MAX_CHARACTERS || /[\0\p{Surrogate}]/u.test(trimmed);
  const form = useRef<FormHandle>(null);
  const pending = useRef(false);
  const lastAttempt = useRef<{ name: string; audience: ConversationAudience; creationOperationId: string } | null>(null);

  async function submit() {
      if (pending.current) return;

    pending.current = true;
    setSubmitting(true);
    setError(null);
    try {
      // A retry of the same request can recover a committed creation after a connection failure.
      if (lastAttempt.current?.name !== trimmed || lastAttempt.current.audience !== audience) {
        lastAttempt.current = { name: trimmed, audience, creationOperationId: generateUUID() };
      }
      const result = await createConversation(ticketId, lastAttempt.current);
      if (result.ok === false) {
        if (result.code === 'INVALID_CONVERSATION') {
                  flushSync(() => setError('name'));
                  form.current?.check();
                } else {
                  setError('create');
                }
                return;
      }
      onCreated(result.conversation.conversationId);
    } catch {
      setError('create');
    } finally {
      pending.current = false;
      setSubmitting(false);
    }
  }

  return (
    <Dialog
      id={id}
      isOpen
      onClose={() => { if (!pending.current) onClose(); }}
      title={t('navigator.newConversation')}
            width="small"
      hideCloseButton={submitting}
      footer={
        <FormActions
          id="new-ticket-conversation"
          cancelId={`${id}-cancel`}
          saveId={`${id}-create`}
          mode="create"
          saveLabel={t('navigator.create')}
          isSaving={submitting}
          onCancel={onClose}
          form={`${id}-form`}
        />
      }
    >
      <Form id={`${id}-form`} ref={form} onSubmit={() => void submit()} error={error === 'create' ? t('navigator.createFailed') : null}>
        <FormField
          label={t('navigator.name')}
          required
          error={nameInvalid || error === 'name'
            ? t('navigator.invalidName', { max: CONVERSATION_NAME_MAX_CHARACTERS })
            : null}
        >
          <Input
            id={`${id}-name`}
            value={name}
            onChange={(event) => { setName(event.target.value); setError(null); }}
            disabled={submitting}
          />
        </FormField>
        <FormField label={t('navigator.audience')}>
          <CustomSelect
            id={`${id}-audience`}
            options={audiences}
            value={audience}
            onValueChange={(value) => {
              const selected = audiences.find((option) => option.value === value);
              if (selected) setAudience(selected.value);
            }}
            disabled={submitting}
          />
        </FormField>
      </Form>
    </Dialog>
  );
}
