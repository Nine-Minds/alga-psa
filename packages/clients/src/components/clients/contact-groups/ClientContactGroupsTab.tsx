'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { EmptyState } from '@alga-psa/ui/components/EmptyState';
import { getErrorMessage } from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  getClientContactGroupOptions,
  listClientContactGroups,
  type ClientContactGroup,
  type ContactGroupOptions,
} from '../../../actions/contactGroupActions';
import ContactGroupDeleteDialog from './ContactGroupDeleteDialog';
import ContactGroupFormDialog from './ContactGroupFormDialog';
import ContactGroupMembersEditor from './ContactGroupMembersEditor';
import { isContactGroupError } from './contactGroupsResult';
import { contactGroupTicketsHref } from '../../../lib/contactGroupTicketsHref';

const NO_OPTIONS: ContactGroupOptions = { boards: [], contacts: [] };

/** A client's contact groups: named sets of its contacts, optionally limiting what they see in the portal. */
export default function ClientContactGroupsTab({ clientId }: { clientId: string }) {
  const { t } = useTranslation('msp/clients');
  const [groups, setGroups] = useState<ClientContactGroup[] | null>(null);
  const [options, setOptions] = useState<ContactGroupOptions>(NO_OPTIONS);
  const [canManage, setCanManage] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expandedIds, setExpandedIds] = useState<string[]>([]);
  const [form, setForm] = useState<{ group?: ClientContactGroup } | null>(null);
  const [deleting, setDeleting] = useState<ClientContactGroup | null>(null);

  const load = useCallback(async (isCurrent: () => boolean = () => true) => {
    try {
      const list = await listClientContactGroups(clientId);
      if (!isCurrent()) return;
      if (isContactGroupError(list)) {
        setError(getErrorMessage(list));
        return;
      }
      const loadedOptions = list.canManage ? await getClientContactGroupOptions(clientId) : NO_OPTIONS;
      if (!isCurrent()) return;
      if (isContactGroupError(loadedOptions)) {
        setError(getErrorMessage(loadedOptions));
        return;
      }
      setError(null);
      setOptions(loadedOptions);
      setCanManage(list.canManage);
      setGroups(list.groups);
    } catch (loadError) {
      console.error('Failed to load contact groups:', loadError);
      if (isCurrent()) setError(t('clientDetails.contactGroups.loadError'));
    }
    // `t` changes identity with the language only; a reload is not needed for that.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clientId]);

  useEffect(() => {
    let current = true;
    setGroups(null);
    void load(() => current);
    return () => { current = false; };
  }, [load]);

  const toggleMembers = (groupId: string) =>
    setExpandedIds((ids) => ids.includes(groupId) ? ids.filter((id) => id !== groupId) : [...ids, groupId]);

  const scopeText = (scope: 'client' | 'contact') => scope === 'contact'
    ? t('clientDetails.contactGroups.scopeSummaryOwn')
    : t('clientDetails.contactGroups.scopeSummaryAll');

  const serviceRequestText = (scope: ClientContactGroup['service_request_scope']) => {
    if (scope === 'client') return t('clientDetails.contactGroups.serviceRequestSummaryClient');
    if (scope === 'group') return t('clientDetails.contactGroups.scopeSummaryGroup');
    return t('clientDetails.contactGroups.serviceRequestSummaryContact');
  };

  const createButton = canManage ? (
    <CreateButton id="client-contact-groups-create-button" onClick={() => setForm({})} label={t('clientDetails.contactGroups.add')} />
  ) : null;

  return (
    <div id="client-contact-groups" className="space-y-4">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h3 className="text-lg font-semibold">{t('clientDetails.contactGroups.title')}</h3>
          <p className="text-sm text-muted-foreground">{t('clientDetails.contactGroups.description')}</p>
        </div>
        {groups && groups.length > 0 && createButton}
      </div>

      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      {!groups && !error && <p className="text-sm text-muted-foreground">{t('clientDetails.contactGroups.loading')}</p>}

      {groups?.length === 0 && (
        <EmptyState
          title={t('clientDetails.contactGroups.empty')}
          description={t('clientDetails.contactGroups.emptyDescription')}
          action={createButton}
        />
      )}

      {groups?.map((group) => {
        const isExpanded = expandedIds.includes(group.group_id);
        return (
          <div key={group.group_id} className="space-y-3 rounded-lg border border-[rgb(var(--color-border-200))] p-4">
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0 space-y-1">
                <p className="font-medium">{group.name}</p>
                {group.description && <p className="text-sm text-muted-foreground">{group.description}</p>}
                <p className="text-sm text-muted-foreground">
                  {t('clientDetails.contactGroups.memberCount', { count: group.members.length })}
                  {' · '}
                  {group.limits_portal_visibility
                    ? t('clientDetails.contactGroups.portalVisibilityLimited', { count: group.boards.length })
                    : t('clientDetails.contactGroups.portalVisibilityNotLimited')}
                </p>
                <p className="text-xs text-muted-foreground">
                  {group.limits_portal_visibility ? (
                    <>
                      {t('clientDetails.contactGroups.scopeSummary', {
                        tickets: scopeText(group.ticket_scope),
                        devices: scopeText(group.asset_scope),
                        projects: scopeText(group.project_scope),
                        serviceRequests: serviceRequestText(group.service_request_scope),
                      })}
                      {group.boards.length > 0 && ` · ${group.boards.map((board) => board.board_name).join(', ')}`}
                    </>
                  ) : t('clientDetails.contactGroups.serviceRequestSummary', {
                    serviceRequests: serviceRequestText(group.service_request_scope),
                  })}
                </p>
              </div>
              <div className="flex shrink-0 gap-2">
                <Button id={`client-contact-groups-tickets-${group.group_id}`} variant="ghost" size="sm" asChild>
                  <Link href={contactGroupTicketsHref(group.group_id)}>
                    {t('clientDetails.contactGroups.viewTickets')}
                  </Link>
                </Button>
                <Button
                  id={`client-contact-groups-members-toggle-${group.group_id}`}
                  variant="ghost"
                  size="sm"
                  aria-expanded={isExpanded}
                  onClick={() => toggleMembers(group.group_id)}
                >
                  {isExpanded ? t('clientDetails.contactGroups.hideMembers') : t('clientDetails.contactGroups.showMembers')}
                </Button>
                {canManage && (
                  <>
                    <Button
                      id={`client-contact-groups-edit-${group.group_id}`}
                      variant="outline"
                      size="sm"
                      onClick={() => setForm({ group })}
                    >
                      {t('clientDetails.contactGroups.edit')}
                    </Button>
                    <Button
                      id={`client-contact-groups-delete-${group.group_id}`}
                      variant="outline"
                      size="sm"
                      onClick={() => setDeleting(group)}
                    >
                      {t('clientDetails.contactGroups.delete')}
                    </Button>
                  </>
                )}
              </div>
            </div>
            {isExpanded && (
              <ContactGroupMembersEditor
                group={group}
                contacts={options.contacts}
                canManage={canManage}
                onChanged={() => load()}
              />
            )}
          </div>
        );
      })}

      {form && (
        <ContactGroupFormDialog
          clientId={clientId}
          group={form.group}
          boards={options.boards}
          onClose={() => setForm(null)}
          onSaved={() => {
            setForm(null);
            void load();
          }}
        />
      )}
      {deleting && (
        <ContactGroupDeleteDialog
          group={deleting}
          onClose={() => setDeleting(null)}
          onDeleted={() => {
            setDeleting(null);
            void load();
          }}
        />
      )}
    </div>
  );
}
