'use client';

import { FormEvent, useEffect, useState } from 'react';
import { useToast } from '@alga-psa/ui';
import { Button } from '@alga-psa/ui/components/Button';
import { SettingsField, SettingsPart, SettingsRow, SettingsSection, SettingsSections } from '@alga-psa/ui/components/SettingsSection';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Switch } from '@alga-psa/ui/components/Switch';
import { Input } from '@alga-psa/ui/components/Input';
import { RadioGroup } from '@alga-psa/ui/components/RadioGroup';
import { TextArea } from '@alga-psa/ui/components/TextArea';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
  type ActionMessageError,
  type ActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import type { IBoard } from '@alga-psa/types';
import {
  createClientPortalVisibilityGroup,
  deleteClientPortalVisibilityGroup,
  getClientPortalVisibilityContacts,
  getClientPortalVisibilityGroup,
  getClientPortalVisibilityGroupBoards,
  getClientPortalVisibilityGroupDeleteImpact,
  getClientPortalVisibilityGroups,
  updateClientPortalVisibilityGroup,
  type VisibilityGroupDeleteImpact
} from '../../actions/client-portal-actions/visibilityGroupActions';
import { VisibilityGroupMembers, type VisibilityGroupMemberContact } from './VisibilityGroupMembers';

type ServiceRequestScope = 'client' | 'contact' | 'group';

type VisibilityGroup = {
  group_id: string;
  client_id: string;
  name: string;
  description: string | null;
  ticket_scope: 'client' | 'contact';
  asset_scope: 'client' | 'contact';
  project_scope: 'client' | 'contact';
  service_request_scope: ServiceRequestScope;
  limits_portal_visibility: boolean;
  board_ids: string[];
  board_count: number;
  assigned_contact_count: number;
};

type ReturnedActionError = ActionMessageError | ActionPermissionError;

function isReturnedActionError(value: unknown): value is ReturnedActionError {
  return isActionMessageError(value) || isActionPermissionError(value);
}

function getReturnedActionError(...values: unknown[]): ReturnedActionError | null {
  return values.find(isReturnedActionError) ?? null;
}

export function VisibilityGroupsSettings() {
  const { t } = useTranslation('client-portal');
  const { toast } = useToast();

  const [groups, setGroups] = useState<VisibilityGroup[]>([]);
  const [contacts, setContacts] = useState<VisibilityGroupMemberContact[]>([]);
  const [boards, setBoards] = useState<IBoard[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null);
  const [pendingDeleteGroupId, setPendingDeleteGroupId] = useState<string | null>(null);
  const [deleteImpact, setDeleteImpact] = useState<VisibilityGroupDeleteImpact | null>(null);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [ticketScope, setTicketScope] = useState<'client' | 'contact'>('client');
  const [assetScope, setAssetScope] = useState<'client' | 'contact'>('client');
  const [projectScope, setProjectScope] = useState<'client' | 'contact'>('client');
  const [serviceRequestScope, setServiceRequestScope] = useState<ServiceRequestScope>('contact');
  const [limitsPortal, setLimitsPortal] = useState(true);
  const [boardIds, setBoardIds] = useState<string[]>([]);
  const [expandedGroupIds, setExpandedGroupIds] = useState<string[]>([]);

  const applyGroupsAndContacts = (groupRows: VisibilityGroup[], contactRows: VisibilityGroupMemberContact[]) => {
    setGroups(groupRows);
    setContacts(contactRows);
  };

  const refreshGroupsAndContacts = async () => {
    const [groupRows, contactRows] = await Promise.all([
      getClientPortalVisibilityGroups(),
      getClientPortalVisibilityContacts(),
    ]);

    const actionError = getReturnedActionError(groupRows, contactRows);
    if (actionError) {
      toast({
        variant: 'destructive',
        title: t('clientSettings.visibilityGroups.loadError', 'Unable to load contact groups'),
        description: getErrorMessage(actionError),
      });
      return;
    }

    applyGroupsAndContacts(groupRows as VisibilityGroup[], contactRows as VisibilityGroupMemberContact[]);
  };

  const loadData = async () => {
    setIsLoading(true);
    try {
      const [groupRows, contactRows, boardRows] = await Promise.all([
        getClientPortalVisibilityGroups(),
        getClientPortalVisibilityContacts(),
        getClientPortalVisibilityGroupBoards(),
      ]);

      const actionError = getReturnedActionError(groupRows, contactRows, boardRows);
      if (actionError) {
        toast({
          variant: 'destructive',
          title: t('clientSettings.visibilityGroups.loadError', 'Unable to load contact groups'),
          description: getErrorMessage(actionError),
        });
        return;
      }

      applyGroupsAndContacts(groupRows as VisibilityGroup[], contactRows as VisibilityGroupMemberContact[]);
      setBoards(boardRows as IBoard[]);
    } catch (error) {
      console.error('Failed to load contact groups', error);
      toast({
        variant: 'destructive',
        title: t('clientSettings.visibilityGroups.loadError', 'Unable to load contact groups')
      });
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    void loadData();
  }, []);

  const resetForm = () => {
    setEditingGroupId(null);
    setName('');
    setDescription('');
    setBoardIds([]);
    setTicketScope('client');
    setAssetScope('client');
    setProjectScope('client');
    setServiceRequestScope('contact');
    setLimitsPortal(true);
  };

  const handleSelectBoards = (boardId: string) => {
    setBoardIds((current) =>
      current.includes(boardId)
        ? current.filter((value) => value !== boardId)
        : [...current, boardId]
    );
  };

  const startEdit = async (groupId: string) => {
    try {
      setIsSaving(true);
      const group = await getClientPortalVisibilityGroup(groupId);
      if (isReturnedActionError(group)) {
        toast({
          variant: 'destructive',
          title: t('clientSettings.visibilityGroups.loadError', 'Unable to load contact groups'),
          description: getErrorMessage(group),
        });
        return;
      }
      if (!group) {
        throw new Error('Group not found');
      }

      setEditingGroupId(group.group_id);
      setName(group.name);
      setDescription(group.description || '');
      setBoardIds(group.board_ids || []);
      setTicketScope(group.ticket_scope);
      setAssetScope(group.asset_scope ?? 'client');
      setProjectScope(group.project_scope ?? 'client');
      setServiceRequestScope(group.service_request_scope ?? 'contact');
      setLimitsPortal(group.limits_portal_visibility !== false);
    } catch (error) {
      console.error('Failed to load contact group', error);
      toast({
        variant: 'destructive',
        title: t('clientSettings.visibilityGroups.loadError', 'Unable to load contact groups')
      });
    } finally {
      setIsSaving(false);
    }
  };

  const submitGroup = async (event: FormEvent) => {
    event.preventDefault();

    const trimmedName = name.trim();
    if (!trimmedName) {
      toast({
        variant: 'destructive',
        title: t('clientSettings.visibilityGroups.nameRequired', 'Contact group name is required')
      });
      return;
    }

    const payload = {
      name: trimmedName,
      description: description.trim() || null,
      limitsPortalVisibility: limitsPortal,
      serviceRequestScope,
      ...(limitsPortal ? { boardIds, ticketScope, assetScope, projectScope } : {})
    };

    setIsSaving(true);
    try {
      const result = editingGroupId
        ? await updateClientPortalVisibilityGroup(editingGroupId, payload)
        : await createClientPortalVisibilityGroup(payload);

      if (isReturnedActionError(result)) {
        toast({
          variant: 'destructive',
          title: t('clientSettings.visibilityGroups.saveError', 'Unable to save contact group'),
          description: getErrorMessage(result),
        });
        return;
      }

      if (editingGroupId) {
        toast({ title: t('clientSettings.visibilityGroups.updateSuccess', 'Contact group updated') });
      } else {
        toast({ title: t('clientSettings.visibilityGroups.createSuccess', 'Contact group created') });
      }

      resetForm();
      await loadData();
    } catch (error) {
      console.error('Failed to save contact group', error);
      toast({
        variant: 'destructive',
        title: t('clientSettings.visibilityGroups.saveError', 'Unable to save contact group')
      });
    } finally {
      setIsSaving(false);
    }
  };

  const showDeleteError = (description: string) => toast({
    variant: 'destructive',
    title: t('clientSettings.visibilityGroups.deleteError', 'Unable to delete contact group'),
    description,
  });

  const deleteMissingText = () =>
    t('clientSettings.visibilityGroups.deleteMissingError', 'This contact group no longer exists.');

  // Read what the delete touches first, so the confirmation always names it.
  const requestDeleteGroup = async (groupId: string) => {
    setIsSaving(true);
    try {
      const impact = await getClientPortalVisibilityGroupDeleteImpact(groupId);
      if (isReturnedActionError(impact)) {
        showDeleteError(getErrorMessage(impact));
        return;
      }
      if (!impact) {
        showDeleteError(deleteMissingText());
        return;
      }
      setDeleteImpact(impact);
      setPendingDeleteGroupId(groupId);
    } catch (error) {
      console.error('Failed to read contact group usage', error);
      toast({
        variant: 'destructive',
        title: t('clientSettings.visibilityGroups.deleteError', 'Unable to delete contact group')
      });
    } finally {
      setIsSaving(false);
    }
  };

  const deleteGroup = async () => {
    if (!pendingDeleteGroupId) {
      return;
    }

    setIsSaving(true);
    try {
      const result = await deleteClientPortalVisibilityGroup(pendingDeleteGroupId, { confirmed: true });

      if (isReturnedActionError(result)) {
        toast({
          variant: 'destructive',
          title: t('clientSettings.visibilityGroups.deleteError', 'Unable to delete contact group'),
          description: getErrorMessage(result),
        });
        return;
      }

      if (!result.ok) {
        showDeleteError(deleteMissingText());
        return;
      }

      await loadData();
      toast({ title: t('clientSettings.visibilityGroups.deleteSuccess', 'Contact group deleted') });
    } catch (error) {
      console.error('Failed to delete contact group', error);
      toast({
        variant: 'destructive',
        title: t('clientSettings.visibilityGroups.deleteError', 'Unable to delete contact group')
      });
    } finally {
      setIsSaving(false);
      setPendingDeleteGroupId(null);
    }
  };

  const serviceRequestText = (scope: ServiceRequestScope) => {
    if (scope === 'client') return t('clientSettings.visibilityGroups.serviceRequestSummaryClient', 'Entire company');
    if (scope === 'group') return t('clientSettings.visibilityGroups.scopeSummaryGroup', 'Group and reports');
    return t('clientSettings.visibilityGroups.serviceRequestSummaryContact', 'Own and reports');
  };

  const toggleMembers = (groupId: string) =>
    setExpandedGroupIds((ids) => ids.includes(groupId) ? ids.filter((id) => id !== groupId) : [...ids, groupId]);

  return (
    <SettingsSections>
      <SettingsSection
        title={t('clientSettings.visibilityGroups.title', 'Contact groups')}
        description={t('clientSettings.visibilityGroups.description', 'Group your contacts and choose what each group sees in the client portal.')}
      >
        <form className="space-y-field" onSubmit={submitGroup}>
          <SettingsField label={t('clientSettings.visibilityGroups.nameLabel', 'Name')} htmlFor="vg-name">
            <Input
              id="vg-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              disabled={isSaving || isLoading}
            />
          </SettingsField>
          <SettingsField label={t('clientSettings.visibilityGroups.descriptionLabel', 'Description')} htmlFor="vg-desc">
            <TextArea
              id="vg-desc"
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              disabled={isSaving || isLoading}
              rows={2}
              wrapperClassName="mb-0"
            />
          </SettingsField>
          <SettingsPart title={t('clientSettings.visibilityGroups.portalSection', 'Portal visibility')}>
            <Switch
              id="visibility-group-limit-portal-switch"
              label={t('clientSettings.visibilityGroups.limitPortalLabel', 'Limit what members see in the client portal')}
              aria-label={t('clientSettings.visibilityGroups.limitPortalLabel', 'Limit what members see in the client portal')}
              checked={limitsPortal}
              onCheckedChange={setLimitsPortal}
              disabled={isSaving || isLoading}
            />
            {!limitsPortal && (
              <p id="visibility-group-limit-off-note" className="text-sm text-muted-foreground">
                {t('clientSettings.visibilityGroups.limitOffNote', 'This group does not limit which tickets, devices and projects its members see in the client portal.')}
              </p>
            )}
            {limitsPortal && (
              <>
              <SettingsField label={t('clientSettings.visibilityGroups.boardLabel', 'Boards')}>
                <div className="flex flex-col gap-head rounded-md border p-tile">
                  {boards.length > 0 ? (
                    boards.map((board) => {
                      if (!board.board_id) {
                        return null;
                      }

                      const boardId = board.board_id;
                      return (
                        <Checkbox
                          key={boardId}
                          id={`visibility-group-board-${boardId}`}
                          label={board.client_portal_visible === false ? (
                            <>
                              {board.board_name}{' '}
                              <span className="text-xs text-muted-foreground">
                                {t('clientSettings.visibilityGroups.boardHiddenFromPortal', 'Hidden from client portal')}
                              </span>
                            </>
                          ) : board.board_name}
                          checked={boardIds.includes(boardId)}
                          disabled={isSaving || isLoading}
                          onChange={() => handleSelectBoards(boardId)}
                        />
                      );
                    })
                  ) : (
                    <p className="text-sm text-muted-foreground">
                      {t('clientSettings.visibilityGroups.noBoards', 'No boards are available')}
                    </p>
                  )}
                </div>
                {boardIds.length === 0 && (
                  <Alert id="visibility-group-no-boards-warning" variant="warning" className="mt-head">
                    <AlertDescription>
                      {t('clientSettings.visibilityGroups.noBoardsWarning', 'This group shows its members no tickets in the client portal.')}
                    </AlertDescription>
                  </Alert>
                )}
              </SettingsField>
              <RadioGroup
                id="portal-visibility-ticket-scope"
                name="portal-visibility-ticket-scope"
                label={t('clientSettings.visibilityGroups.scopeLabel')}
                value={ticketScope}
                onChange={(value) => setTicketScope(value as 'client' | 'contact')}
                disabled={isSaving || isLoading}
                orientation="vertical"
                options={[
                  { value: 'client', label: t('clientSettings.visibilityGroups.scopeClient'), description: t('clientSettings.visibilityGroups.scopeClientDescription') },
                  { value: 'contact', label: t('clientSettings.visibilityGroups.scopeContact'), description: t('clientSettings.visibilityGroups.scopeContactDescription') },
                ]}
              />
              <RadioGroup
                id="portal-visibility-asset-scope"
                name="portal-visibility-asset-scope"
                label={t('clientSettings.visibilityGroups.assetScopeLabel')}
                value={assetScope}
                onChange={(value) => setAssetScope(value as 'client' | 'contact')}
                disabled={isSaving || isLoading}
                orientation="vertical"
                options={[
                  { value: 'client', label: t('clientSettings.visibilityGroups.assetScopeClient'), description: t('clientSettings.visibilityGroups.assetScopeClientDescription') },
                  { value: 'contact', label: t('clientSettings.visibilityGroups.assetScopeContact'), description: t('clientSettings.visibilityGroups.assetScopeContactDescription') },
                ]}
              />
              <RadioGroup
                id="portal-visibility-project-scope"
                name="portal-visibility-project-scope"
                label={t('clientSettings.visibilityGroups.projectScopeLabel')}
                value={projectScope}
                onChange={(value) => setProjectScope(value as 'client' | 'contact')}
                disabled={isSaving || isLoading}
                orientation="vertical"
                options={[
                  { value: 'client', label: t('clientSettings.visibilityGroups.projectScopeClient'), description: t('clientSettings.visibilityGroups.projectScopeClientDescription') },
                  { value: 'contact', label: t('clientSettings.visibilityGroups.projectScopeContact'), description: t('clientSettings.visibilityGroups.projectScopeContactDescription') },
                ]}
              />
              </>
            )}
            <div className="space-y-fact">
              <RadioGroup
                id="portal-visibility-service-request-scope"
                name="portal-visibility-service-request-scope"
                label={t('clientSettings.visibilityGroups.serviceRequestScopeLabel')}
                value={serviceRequestScope}
                onChange={(value) => setServiceRequestScope(value as ServiceRequestScope)}
                disabled={isSaving || isLoading}
                orientation="vertical"
                options={[
                  { value: 'contact', label: t('clientSettings.visibilityGroups.serviceRequestScopeContact'), description: t('clientSettings.visibilityGroups.serviceRequestScopeContactDescription') },
                  { value: 'group', label: t('clientSettings.visibilityGroups.serviceRequestScopeGroup'), description: t('clientSettings.visibilityGroups.serviceRequestScopeGroupDescription') },
                  { value: 'client', label: t('clientSettings.visibilityGroups.serviceRequestScopeClient'), description: t('clientSettings.visibilityGroups.serviceRequestScopeClientDescription') },
                ]}
              />
              <p className="text-sm text-muted-foreground">
                {t('clientSettings.visibilityGroups.serviceRequestScopeHelp', 'This applies even when the group does not limit the portal.')}
              </p>
            </div>
          </SettingsPart>
          <SettingsRow>
            <Button id="visibility-group-submit" type="submit" disabled={isSaving || isLoading}>
              {editingGroupId
                ? t('clientSettings.visibilityGroups.save', 'Save group')
                : t('clientSettings.visibilityGroups.create', 'Create group')}
            </Button>
            {editingGroupId ? (
              <Button id="visibility-group-cancel" type="button" variant="outline" onClick={resetForm} disabled={isSaving || isLoading}>
                {t('clientSettings.visibilityGroups.cancel', 'Cancel')}
              </Button>
            ) : null}
          </SettingsRow>
        </form>

        {isLoading ? (
          <p className="text-sm text-muted-foreground">{t('clientSettings.visibilityGroups.loading', 'Loading groups...')}</p>
        ) : groups.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t('clientSettings.visibilityGroups.empty', 'No contact groups yet.')}</p>
        ) : (
          <div className="space-y-board-card">
            {groups.map((group) => (
              <div key={group.group_id} className="rounded-md border p-tile">
                <div className="flex items-start justify-between gap-toolbar">
                  <div>
                    <p className="font-medium">{group.name}</p>
                    {group.description ? <p className="text-sm text-muted-foreground">{group.description}</p> : null}
                    <p className="text-xs text-muted-foreground">
                      {group.limits_portal_visibility === false
                        ? <>{t('clientSettings.visibilityGroups.portalVisibilityNotLimited', 'Portal visibility: not limited')} · {t('clientSettings.visibilityGroups.serviceRequestSummary', {
                          defaultValue: 'Service requests: {{serviceRequests}}',
                          serviceRequests: serviceRequestText(group.service_request_scope),
                        })}</>
                        : <>{t('clientSettings.visibilityGroups.scopeSummary', {
                          defaultValue: 'Tickets: {{tickets}} · Devices: {{devices}} · Projects: {{projects}} · Service requests: {{serviceRequests}}',
                          tickets: t(group.ticket_scope === 'contact' ? 'clientSettings.visibilityGroups.scopeSummaryOwn' : 'clientSettings.visibilityGroups.scopeSummaryAll'),
                          devices: t(group.asset_scope === 'contact' ? 'clientSettings.visibilityGroups.scopeSummaryOwn' : 'clientSettings.visibilityGroups.scopeSummaryAll'),
                          projects: t(group.project_scope === 'contact' ? 'clientSettings.visibilityGroups.scopeSummaryOwn' : 'clientSettings.visibilityGroups.scopeSummaryAll'),
                          serviceRequests: serviceRequestText(group.service_request_scope),
                        })} · {group.board_count} {t('clientSettings.visibilityGroups.boardCount', 'boards')}</>} · {group.assigned_contact_count} {t('clientSettings.visibilityGroups.assignmentCount', 'assigned contacts')}
                    </p>
                  </div>
                  <div className="flex gap-toolbar">
                    <Button
                      id={`visibility-group-members-toggle-${group.group_id}`}
                      type="button"
                      size="sm"
                      variant="ghost"
                      aria-expanded={expandedGroupIds.includes(group.group_id)}
                      onClick={() => toggleMembers(group.group_id)}
                    >
                      {expandedGroupIds.includes(group.group_id)
                        ? t('clientSettings.visibilityGroups.hideMembers', 'Hide members')
                        : t('clientSettings.visibilityGroups.showMembers', 'Show members')}
                    </Button>
                    <Button
                      id={`visibility-group-edit-${group.group_id}`}
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => void startEdit(group.group_id)}
                      disabled={isSaving}
                    >
                      {t('clientSettings.visibilityGroups.edit', 'Edit')}
                    </Button>
                    <Button
                      id={`visibility-group-delete-${group.group_id}`}
                      type="button"
                      size="sm"
                      variant="destructive"
                      onClick={() => void requestDeleteGroup(group.group_id)}
                      disabled={isSaving}
                    >
                      {t('clientSettings.visibilityGroups.delete', 'Delete')}
                    </Button>
                  </div>
                </div>
                {expandedGroupIds.includes(group.group_id) && (
                  <VisibilityGroupMembers
                    groupId={group.group_id}
                    limitsPortalVisibility={group.limits_portal_visibility !== false}
                    serviceRequestScope={group.service_request_scope}
                    contacts={contacts}
                    onChanged={refreshGroupsAndContacts}
                  />
                )}
              </div>
            ))}
          </div>
        )}
      </SettingsSection>

      <ConfirmationDialog
        id="visibility-group-delete-confirmation"
        isOpen={!!pendingDeleteGroupId}
        onClose={() => setPendingDeleteGroupId(null)}
        onConfirm={deleteGroup}
        title={t('clientSettings.visibilityGroups.deleteDialogTitle', 'Delete contact group')}
        message={(
          <div className="space-y-head">
            <p>{t('clientSettings.visibilityGroups.deleteConfirm', 'Delete this contact group?')}</p>
            {deleteImpact && deleteImpact.members.length > 0 && (
              <>
                <p>{t('clientSettings.visibilityGroups.deleteMembers', 'These contacts are removed from the group:')}</p>
                <ul id="visibility-group-delete-members" className="list-disc pl-indent max-h-40 overflow-y-auto">
                  {deleteImpact.members.map((member) => <li key={member.contact_name_id}>{member.full_name}</li>)}
                </ul>
                {deleteImpact.limitsPortalVisibility && (
                  <p>{t('clientSettings.visibilityGroups.deleteFullAccessNote', 'Members that no other group limits see all of this client’s tickets, devices and projects in the client portal.')}</p>
                )}
                {deleteImpact.serviceRequestScope !== 'contact' && (
                  <p id="visibility-group-delete-requests-note">
                    {deleteImpact.serviceRequestScope === 'group'
                      ? t('clientSettings.visibilityGroups.deleteSharedRequestsNote', 'Members no longer see each other’s service requests, unless another group shares them.')
                      : t('clientSettings.visibilityGroups.deleteAllRequestsNote', 'Members then see only their own service requests and those of their reports, unless another group shares more.')}
                  </p>
                )}
              </>
            )}
            {deleteImpact && deleteImpact.serviceRequestCount > 0 && (
              <p>
                {t('clientSettings.visibilityGroups.deleteForms', {
                  defaultValue: 'Service request forms offered to this group: {{count}}. The group is removed from them.',
                  count: deleteImpact.serviceRequestCount,
                })}
              </p>
            )}
            {deleteImpact?.isClientDefault && (
              <p id="visibility-group-delete-default">
                {t('clientSettings.visibilityGroups.deleteDefault', 'This is the default group for new tickets. New tickets are then no longer shared with a group automatically.')}
              </p>
            )}
            {deleteImpact && deleteImpact.ticketCount > 0 && (
              <p id="visibility-group-delete-tickets">
                {t('clientSettings.visibilityGroups.deleteTickets', {
                  defaultValue: 'Tickets shared with this group: {{count}}. The group is removed from them.',
                  count: deleteImpact.ticketCount,
                })}
              </p>
            )}
          </div>
        )}
        confirmLabel={t('clientSettings.visibilityGroups.delete', 'Delete')}
        cancelLabel={t('clientSettings.visibilityGroups.cancel', 'Cancel')}
        isConfirming={isSaving}
      />
    </SettingsSections>
  );
}
