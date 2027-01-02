'use client';

import { useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { getErrorMessage } from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  deleteClientContactGroup,
  getContactGroupDeleteImpact,
  type ClientContactGroup,
} from '../../../actions/contactGroupActions';
import { isContactGroupError } from './contactGroupsResult';

type Usage = Exclude<Awaited<ReturnType<typeof getContactGroupDeleteImpact>>, { actionError: unknown } | { permissionError: unknown }>;

interface ContactGroupDeleteDialogProps {
  group: ClientContactGroup;
  onClose: () => void;
  onDeleted: () => void;
}

/** Names everything the delete touches before it runs. Mounted only while open. */
export default function ContactGroupDeleteDialog({ group, onClose, onDeleted }: ContactGroupDeleteDialogProps) {
  const { t } = useTranslation('msp/clients');
  const [usage, setUsage] = useState<Usage | null>(null);

  useEffect(() => {
    let cancelled = false;
    const close = (message: string) => {
      if (cancelled) return;
      toast.error(message);
      onClose();
    };
    getContactGroupDeleteImpact(group.group_id)
      .then((result) => {
        if (isContactGroupError(result)) close(getErrorMessage(result));
        else if (!cancelled) setUsage(result as Usage);
      })
      .catch((error) => {
        console.error('Failed to load contact group usage:', error);
        close(t('clientDetails.contactGroups.deleteFailed'));
      });
    return () => { cancelled = true; };
    // Loaded once per open: the dialog is mounted for one group.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [group.group_id]);

  const handleConfirm = async () => {
    if (!usage) return;
    try {
      const result = await deleteClientContactGroup(group.group_id, { confirmed: true });
      if (isContactGroupError(result)) {
        toast.error(getErrorMessage(result));
        return;
      }
      toast.success(t('clientDetails.contactGroups.deleted'));
      onDeleted();
    } catch (error) {
      console.error('Failed to delete contact group:', error);
      toast.error(t('clientDetails.contactGroups.deleteFailed'));
    }
  };

  const memberCount = usage ? usage.members.length + usage.hiddenMemberCount : 0;
  const message = !usage ? t('clientDetails.contactGroups.loading') : (
    <div className="space-y-block text-sm">
      {memberCount === 0 && usage.serviceRequests.length === 0 && usage.ticketCount === 0 && !usage.isClientDefault && (
        <p>{t('clientDetails.contactGroups.deleteUnused')}</p>
      )}
      {usage.members.length > 0 && (
        <div className="space-y-fact">
          <p>{t('clientDetails.contactGroups.deleteMembers', { count: usage.members.length })}</p>
          <ul id="client-contact-groups-delete-members" className="list-disc pl-indent max-h-40 overflow-y-auto">
            {usage.members.map((member) => <li key={member.contact_name_id}>{member.full_name}</li>)}
          </ul>
        </div>
      )}
      {usage.hiddenMemberCount > 0 && (
        <p id="client-contact-groups-delete-hidden-members">
          {t('clientDetails.contactGroups.deleteHiddenMembers', { count: usage.hiddenMemberCount })}
        </p>
      )}
      {memberCount > 0 && usage.limitsPortalVisibility && (
        <p id="client-contact-groups-delete-portal-note" className="font-medium">
          {t('clientDetails.contactGroups.deletePortalNote')}
        </p>
      )}
      {memberCount > 0 && usage.serviceRequestScope !== 'contact' && (
        <p id="client-contact-groups-delete-requests-note" className="font-medium">
          {usage.serviceRequestScope === 'group'
            ? t('clientDetails.contactGroups.deleteSharedRequestsNote')
            : t('clientDetails.contactGroups.deleteAllRequestsNote')}
        </p>
      )}
      {usage.isClientDefault && (
        <p id="client-contact-groups-delete-default">{t('clientDetails.contactGroups.deleteDefault')}</p>
      )}
      {usage.ticketCount > 0 && (
        <p id="client-contact-groups-delete-tickets">
          {t('clientDetails.contactGroups.deleteTickets', { count: usage.ticketCount })}
        </p>
      )}
      {usage.serviceRequests.length > 0 && (
        <div className="space-y-fact">
          <p>{t('clientDetails.contactGroups.deleteForms')}</p>
          <ul id="client-contact-groups-delete-forms" className="list-disc pl-indent max-h-40 overflow-y-auto">
            {usage.serviceRequests.map((form) => (
              <li key={form.definition_id}>
                {form.leftWithoutAudience
                  ? t('clientDetails.contactGroups.deleteFormNobody', { name: form.name })
                  : form.name}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );

  return (
    <ConfirmationDialog
      id="client-contact-groups-delete-dialog"
      isOpen
      onClose={onClose}
      onConfirm={handleConfirm}
      title={t('clientDetails.contactGroups.deleteTitle', { name: group.name })}
      message={message}
      confirmLabel={t('clientDetails.contactGroups.delete')}
      cancelLabel={t('common.actions.cancel')}
      isConfirming={!usage}
    />
  );
}
