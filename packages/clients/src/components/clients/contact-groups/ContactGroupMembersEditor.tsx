'use client';

import { useState } from 'react';
import toast from 'react-hot-toast';
import { Badge } from '@alga-psa/ui/components/Badge';
import { Button } from '@alga-psa/ui/components/Button';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import SearchableSelect from '@alga-psa/ui/components/SearchableSelect';
import { getErrorMessage } from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  addContactToGroup,
  removeContactFromGroup,
  type ClientContactGroup,
  type ContactGroupMember,
  type ContactGroupOptions,
} from '../../../actions/contactGroupActions';
import { isContactGroupError } from './contactGroupsResult';

interface ContactGroupMembersEditorProps {
  group: ClientContactGroup;
  contacts: ContactGroupOptions['contacts'];
  canManage: boolean;
  onChanged: () => Promise<void> | void;
}

interface PendingMove {
  contactId: string;
  name: string;
  currentGroup: string;
  changesPortalAccess: boolean;
}

export default function ContactGroupMembersEditor({ group, contacts, canManage, onChanged }: ContactGroupMembersEditorProps) {
  const { t } = useTranslation('msp/clients');
  const [selectedContactId, setSelectedContactId] = useState('');
  const [pendingMove, setPendingMove] = useState<PendingMove | null>(null);
  const [pendingRemoval, setPendingRemoval] = useState<ContactGroupMember | null>(null);
  const [isBusy, setIsBusy] = useState(false);

  const addable = contacts.filter((contact) => contact.group_id !== group.group_id && !contact.is_inactive);

  const run = async (work: () => Promise<void>) => {
    setIsBusy(true);
    try {
      await work();
    } catch (error) {
      console.error('Failed to change contact group members:', error);
      toast.error(t('clientDetails.contactGroups.memberFailed'));
    } finally {
      setIsBusy(false);
    }
  };

  const addMember = (contactId: string, confirmMove: boolean) => run(async () => {
    const result = await addContactToGroup(group.group_id, contactId, { confirmMove });
    if (isContactGroupError(result)) {
      toast.error(getErrorMessage(result));
      return;
    }
    if (result.ok === false) {
      setPendingMove({
        contactId,
        name: contacts.find((contact) => contact.contact_name_id === contactId)?.full_name ?? '',
        currentGroup: result.currentGroup.name,
        changesPortalAccess: result.currentGroup.limits_portal_visibility || group.limits_portal_visibility,
      });
      return;
    }
    setSelectedContactId('');
    toast.success(t('clientDetails.contactGroups.memberAdded'));
    await onChanged();
  });

  const removeMember = (contactId: string) => run(async () => {
    const result = await removeContactFromGroup(group.group_id, contactId);
    if (isContactGroupError(result)) {
      toast.error(getErrorMessage(result));
      return;
    }
    toast.success(t('clientDetails.contactGroups.memberRemoved'));
    await onChanged();
  });

  return (
    <div className="space-y-3 border-t border-[rgb(var(--color-border-200))] pt-3">
      {group.members.length > 0 ? (
        <ul className="space-y-1">
          {group.members.map((member) => (
            <li key={member.contact_name_id} className="flex items-center justify-between gap-3 text-sm">
              <span className="min-w-0 truncate">
                {member.full_name}
                {member.email && <span className="text-muted-foreground"> · {member.email}</span>}
                {member.is_inactive && (
                  <Badge variant="default-muted" size="sm" className="ml-2">{t('clientDetails.contactGroups.inactive')}</Badge>
                )}
              </span>
              {canManage && (
                <Button
                  id={`client-contact-groups-remove-member-${member.contact_name_id}`}
                  variant="ghost"
                  size="sm"
                  aria-label={t('clientDetails.contactGroups.removeMemberLabel', { name: member.full_name })}
                  onClick={() => group.limits_portal_visibility
                    ? setPendingRemoval(member)
                    : void removeMember(member.contact_name_id)}
                  disabled={isBusy}
                >
                  {t('clientDetails.contactGroups.removeMember')}
                </Button>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted-foreground">{t('clientDetails.contactGroups.noMembers')}</p>
      )}

      {canManage && (
        <div className="flex items-end gap-2">
          <div className="flex-1 min-w-0">
            <SearchableSelect
              id={`client-contact-groups-add-member-select-${group.group_id}`}
              label={t('clientDetails.contactGroups.addMemberLabel')}
              options={addable.map((contact) => ({
                value: contact.contact_name_id,
                label: contact.email ? `${contact.full_name} (${contact.email})` : contact.full_name,
              }))}
              value={selectedContactId}
              onChange={setSelectedContactId}
              placeholder={t('clientDetails.contactGroups.addMemberPlaceholder')}
              emptyMessage={t('clientDetails.contactGroups.addMemberEmpty')}
              dropdownMode="overlay"
              disabled={isBusy}
            />
          </div>
          <Button
            id={`client-contact-groups-add-member-button-${group.group_id}`}
            variant="outline"
            onClick={() => void addMember(selectedContactId, false)}
            disabled={isBusy || !selectedContactId}
          >
            {t('clientDetails.contactGroups.addMember')}
          </Button>
        </div>
      )}

      <ConfirmationDialog
        id="client-contact-groups-move-dialog"
        isOpen={pendingMove !== null}
        onClose={() => setPendingMove(null)}
        onConfirm={async () => {
          const move = pendingMove;
          setPendingMove(null);
          if (move) await addMember(move.contactId, true);
        }}
        title={t('clientDetails.contactGroups.moveTitle')}
        message={(
          <>
            {t('clientDetails.contactGroups.moveMessage', {
              name: pendingMove?.name ?? '',
              current: pendingMove?.currentGroup ?? '',
              next: group.name,
            })}
            {pendingMove?.changesPortalAccess && <> {t('clientDetails.contactGroups.movePortalNote')}</>}
          </>
        )}
        confirmLabel={t('clientDetails.contactGroups.moveConfirm')}
        cancelLabel={t('common.actions.cancel')}
      />
      <ConfirmationDialog
        id="client-contact-groups-remove-member-dialog"
        isOpen={pendingRemoval !== null}
        onClose={() => setPendingRemoval(null)}
        onConfirm={async () => {
          const member = pendingRemoval;
          setPendingRemoval(null);
          if (member) await removeMember(member.contact_name_id);
        }}
        title={t('clientDetails.contactGroups.removeTitle')}
        message={t('clientDetails.contactGroups.removeMessage', { name: pendingRemoval?.full_name ?? '' })}
        confirmLabel={t('clientDetails.contactGroups.removeMember')}
        cancelLabel={t('common.actions.cancel')}
      />
    </div>
  );
}
