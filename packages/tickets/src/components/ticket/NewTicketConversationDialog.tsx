'use client';

import { useRef, useState, type FormEvent } from 'react';
import { CONVERSATION_NAME_MAX_CHARACTERS, type ConversationAudience } from '@alga-psa/conversations';
import { generateUUID } from '@alga-psa/core';
import { Button } from '@alga-psa/ui/components/Button';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { Input } from '@alga-psa/ui/components/Input';
import { Label } from '@alga-psa/ui/components/Label';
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
  const form = useRef<HTMLFormElement>(null);
  const pending = useRef(false);
  const lastAttempt = useRef<{ name: string; audience: ConversationAudience; creationOperationId: string } | null>(null);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending.current) return;

    const trimmed = name.trim();
    if (!trimmed || [...trimmed].length > CONVERSATION_NAME_MAX_CHARACTERS || /[\0\p{Surrogate}]/u.test(trimmed)) {
      setError('name');
      return;
    }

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
        setError(result.code === 'INVALID_CONVERSATION' ? 'name' : 'create');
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
      className="max-w-md"
      hideCloseButton={submitting}
      footer={
        <div className="flex justify-end gap-toolbar">
          <Button id={`${id}-cancel`} type="button" variant="ghost" onClick={onClose} disabled={submitting}>
            {t('common:actions.cancel')}
          </Button>
          <Button id={`${id}-create`} type="button" onClick={() => form.current?.requestSubmit()} disabled={submitting}>
            {submitting ? t('navigator.creating') : t('navigator.create')}
          </Button>
        </div>
      }
    >
      <DialogContent>
        <form id={`${id}-form`} ref={form} onSubmit={submit} className="mt-2 space-y-field">
          <div className="space-y-label">
            <Label htmlFor={`${id}-name`}>{t('navigator.name')}</Label>
            <Input
              id={`${id}-name`}
              value={name}
              onChange={(event) => { setName(event.target.value); setError(null); }}
              disabled={submitting}
              aria-invalid={error === 'name'}
              aria-describedby={error === 'name' ? `${id}-error` : undefined}
            />
          </div>
          <CustomSelect
            id={`${id}-audience`}
            label={t('navigator.audience')}
            options={audiences}
            value={audience}
            onValueChange={(value) => {
              const selected = audiences.find((option) => option.value === value);
              if (selected) setAudience(selected.value);
            }}
            disabled={submitting}
          />
          {error && (
            <p id={`${id}-error`} role="alert" className="text-sm text-destructive">
              {error === 'name' ? t('navigator.invalidName', { max: CONVERSATION_NAME_MAX_CHARACTERS }) : t('navigator.createFailed')}
            </p>
          )}
        </form>
      </DialogContent>
    </Dialog>
  );
}
