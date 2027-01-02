'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { Star } from 'lucide-react';
import toast from 'react-hot-toast';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { EmptyState } from '@alga-psa/ui/components/EmptyState';
import { Tooltip } from '@alga-psa/ui/components/Tooltip';
import { getErrorMessage } from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  getClientContactGroupOptions,
  listClientContactGroups,
  setClientDefaultContactGroup,
  type ClientContactGroup,
  type ContactGroupOptions,
} from '../../../actions/contactGroupActions';
import ContactGroupDeleteDialog from './ContactGroupDeleteDialog';
import ContactGroupFormDialog from './ContactGroupFormDialog';
import ContactGroupMembersEditor from './ContactGroupMembersEditor';
import { isContactGroupError } from './contactGroupsResult';
import { contactGroupTicketsHref } from '../../../lib/contactGroupTicketsHref';

const NO_OPTIONS: ContactGroupOptions = { boards: [], contacts: [] };

interface ClientContactGroupsTabProps {
  clientId: string;
  /** Changes when the client's default group changed elsewhere on the screen. */
  revision?: number;
  onChanged?: () => void;
}

/** A client's contact groups: named sets of its contacts, optionally limiting what they see in the portal. */
export default function ClientContactGroupsTab({ clientId, revision = 0, onChanged }: ClientContactGroupsTabProps) {
  const { t } = useTranslation('msp/clients');
  const [groups, setGroups] = useState<ClientContactGroup[] | null>(null);
  const [options, setOptions] = useState<ContactGroupOptions>(NO_OPTIONS);
  const [canManage, setCanManage] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expandedIds, setExpandedIds] = useState<string[]>([]);
  const [form, setForm] = useState<{ group?: ClientContactGroup } | null>(null);
  const [deleting, setDeleting] = useState<ClientContactGroup | null>(null);
  const [isSavingDefault, setIsSavingDefault] = useState(false);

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

  useEffect(() => { setGroups(null); }, [clientId]);

  useEffect(() => {
    let current = true;
    void load(() => current);
    return () => { current = false; };
  }, [load, revision]);

  const refresh = async () => {
    await load();
    onChanged?.();
  };

  const toggleDefault = async (group: ClientContactGroup) => {
    if (isSavingDefault) return;
    setIsSavingDefault(true);
    try {
      const result = await setClientDefaultContactGroup(clientId, group.is_client_default ? null : group.group_id);
      if (isContactGroupError(result)) {
        toast.error(getErrorMessage(result));
        return;
      }
      await refresh();
    } catch (saveError) {
      console.error('Failed to save the default contact group:', saveError);
      toast.error(t('clientDetails.contactGroups.defaultFailed'));
    } finally {
      setIsSavingDefault(false);
    }
  };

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

  const defaultStar = (group: ClientContactGroup) => {
    if (!canManage && !group.is_client_default) return null;
    const label = t('clientDetails.contactGroups.defaultLabel', { name: group.name });
    const icon = (
      <Star
        aria-hidden="true"
        className={`h-4 w-4 ${group.is_client_default ? 'fill-current text-warning' : 'text-muted-foreground'}`}
      />
    );
    return (
      <Tooltip content={t('clientDetails.contactGroups.defaultTooltip')} className="max-w-xs">
        {canManage ? (
          <Button
            id={`client-contact-groups-default-${group.group_id}`}
            variant="ghost"
            size="sm"
            aria-pressed={group.is_client_default}
            aria-label={label}
            onClick={() => void toggleDefault(group)}
          >
            {icon}
          </Button>
        ) : (
          <span id={`client-contact-groups-default-${group.group_id}`} role="img" aria-label={label} className="inline-flex p-fact">
            {icon}
          </span>
        )}
      </Tooltip>
    );
  };

  const createButton = canManage ? (
    <CreateButton id="client-contact-groups-create-button" onClick={() => setForm({})} label={t('clientDetails.contactGroups.add')} />
  ) : null;

  return (
    <div id="client-contact-groups" className="space-y-block">
      <div className="flex items-start justify-between gap-block">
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
          <div key={group.group_id} className="space-y-field rounded-lg border border-[rgb(var(--color-border-200))] p-tile">
            <div className="flex items-start justify-between gap-block">
              <div className="min-w-0 space-y-fact">
                <div className="flex items-center gap-toolbar">
                  <p className="font-medium">{group.name}</p>
                  {defaultStar(group)}
                </div>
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
              <div className="flex shrink-0 gap-toolbar">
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
                onChanged={refresh}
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
            void refresh();
          }}
        />
      )}
      {deleting && (
        <ContactGroupDeleteDialog
          group={deleting}
          onClose={() => setDeleting(null)}
          onDeleted={() => {
            setDeleting(null);
            void refresh();
          }}
        />
      )}
    </div>
  );
}
