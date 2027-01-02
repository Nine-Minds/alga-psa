'use client';

import { useState } from 'react';
import { useToast } from '@alga-psa/ui';
import { Button } from '@alga-psa/ui/components/Button';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import SearchableSelect from '@alga-psa/ui/components/SearchableSelect';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import {
  addClientPortalVisibilityGroupMember,
  removeClientPortalVisibilityGroupMember,
} from '../../actions/client-portal-actions/visibilityGroupActions';

export interface VisibilityGroupMemberContact {
  contact_name_id: string;
  full_name: string;
  email: string | null;
  group_ids: string[];
}

interface VisibilityGroupMembersProps {
  groupId: string;
  limitsPortalVisibility: boolean;
  serviceRequestScope: 'client' | 'contact' | 'group';
  /** Every contact of the client; the ones in this group are its members. */
  contacts: VisibilityGroupMemberContact[];
  onChanged: () => Promise<void>;
}

export function VisibilityGroupMembers({ groupId, limitsPortalVisibility, serviceRequestScope, contacts, onChanged }: VisibilityGroupMembersProps) {
  const { t } = useTranslation('client-portal');
  const { toast } = useToast();
  const [selectedContactId, setSelectedContactId] = useState('');
  const [pendingRemoval, setPendingRemoval] = useState<VisibilityGroupMemberContact | null>(null);
  const [isBusy, setIsBusy] = useState(false);

  const members = contacts.filter((contact) => contact.group_ids.includes(groupId));
  const addable = contacts.filter((contact) => !contact.group_ids.includes(groupId));

  // Leaving matters in the portal when the group limits its members or shares service requests with them.
  const changesPortalAccess = limitsPortalVisibility || serviceRequestScope !== 'contact';
  const removalName = pendingRemoval?.full_name || pendingRemoval?.email || '';
  const removalMessage = [
    t('clientSettings.visibilityGroups.removeMessage', { defaultValue: '{{name}} leaves this group.', name: removalName }),
    limitsPortalVisibility && t('clientSettings.visibilityGroups.removeFullAccessNote', 'If no other group limits them, they see all of this client’s tickets, devices and projects in the client portal.'),
    serviceRequestScope === 'group' && t('clientSettings.visibilityGroups.removeSharedRequestsNote', {
      defaultValue: '{{name}} and the other members no longer see each other’s service requests, unless another group shares them.',
      name: removalName,
    }),
    serviceRequestScope === 'client' && t('clientSettings.visibilityGroups.removeAllRequestsNote', {
      defaultValue: '{{name}} then sees only their own service requests and those of their reports, unless another group shares more.',
      name: removalName,
    }),
  ].filter(Boolean).join(' ');

  const showError = (description?: string) => toast({
    variant: 'destructive',
    title: t('clientSettings.visibilityGroups.memberFailed', 'Failed to change the group’s members'),
    ...(description ? { description } : {}),
  });

  const change = async (
    action: typeof addClientPortalVisibilityGroupMember,
    contactId: string,
    successMessage: string
  ) => {
    setIsBusy(true);
    try {
      const result = await action({ groupId, contactId });
      if (isActionMessageError(result) || isActionPermissionError(result)) {
        showError(getErrorMessage(result));
        return;
      }
      setSelectedContactId('');
      toast({ title: successMessage });
      await onChanged();
    } catch (error) {
      console.error('Failed to change contact group members', error);
      showError();
    } finally {
      setIsBusy(false);
    }
  };

  const removeMember = (contactId: string) =>
    change(removeClientPortalVisibilityGroupMember, contactId, t('clientSettings.visibilityGroups.memberRemoved', 'Contact removed from the group'));

  return (
    <div className="mt-field space-y-field border-t pt-field">
      {members.length > 0 ? (
        <ul className="space-y-fact">
          {members.map((member) => (
            <li key={member.contact_name_id} className="flex items-center justify-between gap-toolbar text-sm">
              <span className="min-w-0 truncate">
                {member.full_name || member.email}
                {member.full_name && member.email && <span className="text-muted-foreground"> · {member.email}</span>}
              </span>
              <Button
                id={`visibility-group-${groupId}-remove-member-${member.contact_name_id}`}
                type="button"
                variant="ghost"
                size="sm"
                aria-label={t('clientSettings.visibilityGroups.removeMemberLabel', {
                  defaultValue: 'Remove {{name}} from the group',
                  name: member.full_name || member.email,
                })}
                onClick={() => changesPortalAccess
                  ? setPendingRemoval(member)
                  : void removeMember(member.contact_name_id)}
                disabled={isBusy}
              >
                {t('clientSettings.visibilityGroups.removeMember', 'Remove')}
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted-foreground">{t('clientSettings.visibilityGroups.noMembers', 'No members yet')}</p>
      )}

      <div className="flex items-end gap-toolbar">
        <div className="min-w-0 flex-1">
          <SearchableSelect
            id={`visibility-group-add-member-select-${groupId}`}
            label={t('clientSettings.visibilityGroups.addMemberLabel', 'Add a contact')}
            options={addable.map((contact) => ({
              value: contact.contact_name_id,
              label: contact.email ? `${contact.full_name} (${contact.email})` : contact.full_name,
            }))}
            value={selectedContactId}
            onChange={setSelectedContactId}
            placeholder={t('clientSettings.visibilityGroups.addMemberPlaceholder', 'Select a contact')}
            emptyMessage={t('clientSettings.visibilityGroups.addMemberEmpty', 'No contacts to add')}
            dropdownMode="overlay"
            disabled={isBusy}
          />
        </div>
        <Button
          id={`visibility-group-add-member-button-${groupId}`}
          type="button"
          variant="outline"
          onClick={() => void change(
            addClientPortalVisibilityGroupMember,
            selectedContactId,
            t('clientSettings.visibilityGroups.memberAdded', 'Contact added to the group')
          )}
          disabled={isBusy || !selectedContactId}
        >
          {t('clientSettings.visibilityGroups.addMember', 'Add')}
        </Button>
      </div>

      <ConfirmationDialog
        id="visibility-group-remove-member-confirmation"
        isOpen={pendingRemoval !== null}
        onClose={() => setPendingRemoval(null)}
        onConfirm={async () => {
          const member = pendingRemoval;
          setPendingRemoval(null);
          if (member) await removeMember(member.contact_name_id);
        }}
        title={t('clientSettings.visibilityGroups.removeTitle', 'Remove from group?')}
        message={removalMessage}
        confirmLabel={t('clientSettings.visibilityGroups.removeMember', 'Remove')}
        cancelLabel={t('clientSettings.visibilityGroups.cancel', 'Cancel')}
      />
    </div>
  );
}
