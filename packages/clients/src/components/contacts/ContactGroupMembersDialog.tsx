'use client';

import React, { useEffect, useMemo, useState } from 'react';
import type { IContact, IContactGroup } from '@alga-psa/types';
import {
  addContactsToContactGroup,
  getContactGroupById,
  getContactsByClient,
  removeContactFromContactGroup,
} from '@alga-psa/clients/actions';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Button } from '@alga-psa/ui/components/Button';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@alga-psa/ui/components/Dialog';
import MultiContactPicker from '@alga-psa/ui/components/MultiContactPicker';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';

const isActionError = (value: unknown): boolean =>
  isActionMessageError(value) || isActionPermissionError(value);

interface ContactGroupMembersDialogProps {
  idPrefix: string;
  group: IContactGroup | null;
  isOpen: boolean;
  onClose: () => void;
  onChanged: (group: IContactGroup) => Promise<void> | void;
}

export function ContactGroupMembersDialog({
  idPrefix,
  group,
  isOpen,
  onClose,
  onChanged,
}: ContactGroupMembersDialogProps) {
  const { t } = useTranslation('msp/contacts');
  const [addValues, setAddValues] = useState<string[]>([]);
  const [contacts, setContacts] = useState<IContact[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen || !group) return;

    let active = true;
    setAddValues([]);
    setContacts([]);
    setError(null);
    getContactsByClient(group.client_id, 'active')
      .then((result) => {
        if (!active) return;
        if (isActionError(result)) {
          setError(getErrorMessage(result));
          return;
        }
        setContacts(result as IContact[]);
      })
      .catch((cause) => {
        if (active) {
          console.error('Error loading contacts for group member edit:', cause);
          setError(getErrorMessage(cause));
        }
      });

    return () => {
      active = false;
    };
  }, [group, isOpen]);

  const existing = useMemo(
    () => new Set((group?.members ?? []).map((member) => member.contact_name_id)),
    [group?.members],
  );

  if (!group) return null;

  const runMutation = async (mutation: () => Promise<unknown>) => {
    if (!group) return;
    setBusy(true);
    setError(null);
    try {
      const result = await mutation();
      if (isActionError(result)) {
        setError(getErrorMessage(result));
        return;
      }

      const refreshed = await getContactGroupById(group.group_id);
      if (isActionError(refreshed)) {
        setError(getErrorMessage(refreshed));
        return;
      }
      const updatedGroup = refreshed as IContactGroup;
      await onChanged(updatedGroup);
      setAddValues([]);
    } catch (cause) {
      console.error('Error changing contact group members:', cause);
      setError(getErrorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  const footer = (
    <div className="flex justify-end gap-2">
      <Button id={`${idPrefix}-members-done`} variant="secondary" disabled={busy} onClick={onClose}>
        {t('common.actions.done', { defaultValue: 'Done' })}
      </Button>
      <Button
        id={`${idPrefix}-members-add`}
        disabled={busy || addValues.length === 0}
        onClick={() => void runMutation(() => addContactsToContactGroup(group.group_id, addValues))}
      >
        {t('clientContactGroupsList.edit.addBtn', { defaultValue: 'Add to group' })}
      </Button>
    </div>
  );

  return (
    <Dialog isOpen={isOpen} onClose={onClose} footer={footer}>
      <DialogContent className="max-w-xl">
        <DialogHeader>
          <DialogTitle>{t('clientContactGroupsList.edit.title', { defaultValue: 'Edit group members' })}</DialogTitle>
        </DialogHeader>
        <p className="mb-2 text-sm text-[rgb(var(--color-text-600))]">{group?.name}</p>
        {error && (
          <Alert variant="destructive" className="mb-2">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        <div className="mb-4 max-h-[35vh] space-y-2 overflow-y-auto">
          {(group?.members ?? []).map((member) => (
            <div key={member.contact_name_id} className="flex items-center justify-between border-b border-[rgb(var(--color-border-100))] pb-1 text-sm">
              <span>
                {member.full_name}
                {member.email ? <span className="text-[rgb(var(--color-text-500))]"> — {member.email}</span> : null}
              </span>
              <Button
                id={`${idPrefix}-members-remove-${member.contact_name_id}`}
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={() => void runMutation(() => removeContactFromContactGroup(group.group_id, member.contact_name_id))}
              >
                {t('clientContactGroupsList.edit.remove', { defaultValue: 'Remove' })}
              </Button>
            </div>
          ))}
          {(group?.members ?? []).length === 0 && (
            <p className="text-sm text-[rgb(var(--color-text-500))]">
              {t('clientContactGroupsList.empty.members', { defaultValue: 'No members yet.' })}
            </p>
          )}
        </div>
        <MultiContactPicker
          id={`${idPrefix}-members-add-picker`}
          label={t('clientContactGroupsList.edit.addLabel', { defaultValue: 'Add contacts' })}
          values={addValues}
          onValuesChange={setAddValues}
          contacts={contacts}
          clientId={group?.client_id}
          isContactEligible={(contact) => !existing.has(contact.contact_name_id)}
        />
      </DialogContent>
    </Dialog>
  );
}
