'use client';

import React, { useEffect, useRef, useState } from 'react';
import type { IContact, IContactGroup } from '@alga-psa/types';
import { createContactGroup, getContactsByClient } from '@alga-psa/clients/actions';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Button } from '@alga-psa/ui/components/Button';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@alga-psa/ui/components/Dialog';
import { Input } from '@alga-psa/ui/components/Input';
import MultiContactPicker from '@alga-psa/ui/components/MultiContactPicker';
import { AsyncClientPicker } from '@alga-psa/ui/components/AsyncClientPicker';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

const isActionError = (value: unknown): boolean =>
  isActionMessageError(value) || isActionPermissionError(value);

interface ContactGroupCreateDialogProps {
  isOpen: boolean;
  clientId?: string | null;
  error?: string | null;
  onClose: () => void;
  onCreated: (group: IContactGroup) => Promise<void> | void;
}

export function ContactGroupCreateDialog({
  isOpen,
  clientId: fixedClientId,
  error,
  onClose,
  onCreated,
}: ContactGroupCreateDialogProps) {
  const { t } = useTranslation('msp/contacts');
  const [selectedClientId, setSelectedClientId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [memberIds, setMemberIds] = useState<string[]>([]);
  const [contacts, setContacts] = useState<IContact[]>([]);
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const clientId = fixedClientId ?? selectedClientId;

  useEffect(() => {
    if (!isOpen) {
      setSelectedClientId(null);
      setName('');
      setDescription('');
      setMemberIds([]);
      setContacts([]);
      setLocalError(null);
      return;
    }

    setMemberIds([]);
    if (!clientId) {
      setContacts([]);
      return;
    }

    let active = true;
    setContacts([]);
    getContactsByClient(clientId, 'active')
      .then((result) => {
        if (!active) return;
        if (isActionError(result)) {
          setLocalError(getErrorMessage(result));
          return;
        }
        setContacts(result as IContact[]);
      })
      .catch((cause) => {
        if (active) {
          console.error('Error loading contacts for group create:', cause);
          setLocalError(getErrorMessage(cause));
        }
      });

    return () => {
      active = false;
    };
  }, [clientId, isOpen]);

  const handleSubmit = async () => {
    if (!clientId) {
      setLocalError(t('contactGroupsPage.create.clientRequired', { defaultValue: 'Select a client first.' }));
      return;
    }
    if (!name.trim()) {
      setLocalError(t('clientContactGroupsList.create.nameRequired', { defaultValue: 'Group name is required.' }));
      return;
    }

    setBusy(true);
    setLocalError(null);
    try {
      const result = await createContactGroup({
        client_id: clientId,
        name: name.trim(),
        description: description.trim() || undefined,
        member_ids: memberIds,
      });
      if (isActionError(result)) {
        setLocalError(getErrorMessage(result));
        return;
      }
      await onCreated(result as IContactGroup);
    } catch (cause) {
      console.error('Error creating contact group:', cause);
      setLocalError(getErrorMessage(cause) || t('clientContactGroupsList.create.failed', { defaultValue: 'Failed to create group.' }));
    } finally {
      setBusy(false);
    }
  };

  const footer = (
    <div className="flex justify-end gap-2">
      <Button id="contact-group-create-cancel-btn" variant="secondary" disabled={busy} onClick={onClose}>
        {t('common.actions.cancel', { defaultValue: 'Cancel' })}
      </Button>
      <Button
        id="contact-group-create-save-btn"
        type="button"
        disabled={busy}
        onClick={() => formRef.current?.requestSubmit()}
      >
        {t('common.actions.create', { defaultValue: 'Create' })}
      </Button>
    </div>
  );

  return (
    <Dialog isOpen={isOpen} onClose={onClose} footer={footer}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>{t('clientContactGroupsList.create.title', { defaultValue: 'Add contact group' })}</DialogTitle>
        </DialogHeader>
        {(localError || error) && (
          <Alert variant="destructive" className="mb-2">
            <AlertDescription>{localError ?? error}</AlertDescription>
          </Alert>
        )}
        <form
          ref={formRef}
          id="contact-group-create-form"
          onSubmit={(event) => {
            event.preventDefault();
            void handleSubmit();
          }}
        >
          <div className="space-y-3">
            {!fixedClientId && (
              <div>
                <label htmlFor="contact-group-create-client-picker" className="mb-1 block text-sm font-medium">
                  {t('contactGroupsPage.create.clientLabel', { defaultValue: 'Client' })}
                </label>
                <AsyncClientPicker
                  id="contact-group-create-client-picker"
                  selectedClientId={selectedClientId}
                  onSelect={(value) => {
                    setLocalError(null);
                    setSelectedClientId(value);
                  }}
                />
              </div>
            )}
            <div>
              <label htmlFor="contact-group-create-name" className="mb-1 block text-sm font-medium">
                {t('clientContactGroupsList.create.nameLabel', { defaultValue: 'Group name' })}
              </label>
              <Input
                id="contact-group-create-name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                maxLength={255}
              />
            </div>
            <div>
              <label htmlFor="contact-group-create-description" className="mb-1 block text-sm font-medium">
                {t('clientContactGroupsList.create.descriptionLabel', { defaultValue: 'Description' })}
              </label>
              <Input
                id="contact-group-create-description"
                value={description}
                onChange={(event) => setDescription(event.target.value)}
              />
            </div>
            <MultiContactPicker
              id="contact-group-create-members-picker"
              label={t('clientContactGroupsList.create.membersLabel', { defaultValue: 'Members' })}
              values={memberIds}
              onValuesChange={setMemberIds}
              contacts={contacts}
              clientId={clientId ?? undefined}
              isContactEligible={() => true}
            />
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
