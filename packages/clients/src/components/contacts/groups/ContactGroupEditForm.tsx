'use client';

import React, { useState } from 'react';
import type { IContactGroup, IContactGroupMember } from '@alga-psa/types';
import {
  deleteContactGroupAvatar,
  getContactGroupById,
  updateContactGroup,
  uploadContactGroupAvatar,
} from '@alga-psa/clients/actions';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Button } from '@alga-psa/ui/components/Button';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { DrawerFooter } from '@alga-psa/ui/components/Drawer';
import EntityImageUpload from '@alga-psa/ui/components/EntityImageUpload';
import { Input } from '@alga-psa/ui/components/Input';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { usePanelSubmitShortcut } from '@alga-psa/ui/keyboard-shortcuts';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { ContactGroupMembersEditor } from './ContactGroupMembersEditor';

const isActionError = (value: unknown): boolean =>
  isActionMessageError(value) || isActionPermissionError(value);

interface ContactGroupEditFormProps {
  group: IContactGroup;
  onSaved: (group: IContactGroup) => void;
  /** Icon uploads save immediately, so the caller hears about them even if the form is then cancelled. */
  onAvatarChange?: (avatarUrl: string | null) => void;
  onCancel: () => void;
}

/** Drawer form for a group: icon, name, description, status and ordered members, saved together. */
export function ContactGroupEditForm({ group, onSaved, onAvatarChange, onCancel }: ContactGroupEditFormProps) {
  const { t } = useTranslation('msp/contacts');
  const [name, setName] = useState(group.name);
  const [description, setDescription] = useState(group.description ?? '');
  const [isInactive, setIsInactive] = useState(group.is_inactive);
  const [members, setMembers] = useState<IContactGroupMember[]>(group.members ?? []);
  const [avatarUrl, setAvatarUrl] = useState<string | null>(group.avatarUrl ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSave = async () => {
    if (busy) return;
    if (!name.trim()) {
      setError(t('clientContactGroupsList.create.nameRequired', { defaultValue: 'Group name is required.' }));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await updateContactGroup(group.group_id, {
        name: name.trim(),
        description: description.trim(),
        is_inactive: isInactive,
        member_ids: members.map((member) => member.contact_name_id),
      });
      if (isActionError(result)) {
        setError(getErrorMessage(result));
        return;
      }
      const refreshed = await getContactGroupById(group.group_id);
      if (isActionError(refreshed)) {
        setError(getErrorMessage(refreshed));
        return;
      }
      onSaved(refreshed as IContactGroup);
    } catch (cause) {
      console.error('Error updating contact group:', cause);
      setError(t('contactGroupDetail.edit.failed', { defaultValue: 'Failed to update group.' }));
    } finally {
      setBusy(false);
    }
  };

  usePanelSubmitShortcut(() => { void handleSave(); });

  return (
    <form
      id="contact-group-edit-form"
      className="space-y-4 p-6"
      onSubmit={(event) => {
        event.preventDefault();
        void handleSave();
      }}
    >
      <h2 className="text-lg font-semibold text-[rgb(var(--color-text-900))]">
        {t('contactGroupDetail.edit.title', { defaultValue: 'Edit group' })}
      </h2>
      {error ? (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}
      <EntityImageUpload
        entityType="contact_group"
        entityId={group.group_id}
        entityName={name || group.name}
        imageUrl={avatarUrl}
        uploadAction={uploadContactGroupAvatar}
        deleteAction={deleteContactGroupAvatar}
        onImageChange={(url) => {
          setAvatarUrl(url);
          onAvatarChange?.(url);
        }}
        size="md"
      />
      <div>
        <label htmlFor="contact-group-edit-name" className="mb-1 block text-sm font-medium">
          {t('clientContactGroupsList.create.nameLabel', { defaultValue: 'Group name' })}
        </label>
        <Input id="contact-group-edit-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={255} />
      </div>
      <div>
        <label htmlFor="contact-group-edit-description" className="mb-1 block text-sm font-medium">
          {t('clientContactGroupsList.create.descriptionLabel', { defaultValue: 'Description' })}
        </label>
        <TextArea
          id="contact-group-edit-description"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          rows={3}
        />
      </div>
      <Checkbox
        id="contact-group-edit-inactive"
        checked={isInactive}
        onChange={(e) => setIsInactive(e.target.checked)}
        label={t('contactGroupDetail.edit.inactiveLabel', { defaultValue: 'Mark group inactive' })}
      />
      <div>
        <h3 className="mb-2 text-sm font-medium">
          {t('contactGroupDetail.members.title', { defaultValue: 'Members' })}
        </h3>
        <ContactGroupMembersEditor
          idPrefix="contact-group-edit"
          clientId={group.client_id}
          members={members}
          onChange={setMembers}
          disabled={busy}
        />
      </div>
      <DrawerFooter>
        <Button id="contact-group-edit-cancel" type="button" variant="ghost" disabled={busy} onClick={onCancel}>
          {t('common.actions.cancel', { defaultValue: 'Cancel' })}
        </Button>
        <Button id="contact-group-edit-save" type="submit" disabled={busy}>
          {t('common.actions.save', { defaultValue: 'Save' })}
        </Button>
      </DrawerFooter>
    </form>
  );
}
