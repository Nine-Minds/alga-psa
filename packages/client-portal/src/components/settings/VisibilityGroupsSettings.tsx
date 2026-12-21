'use client';

import { FormEvent, useEffect, useState } from 'react';
import { useToast } from '@alga-psa/ui';
import { Button } from '@alga-psa/ui/components/Button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@alga-psa/ui/components/Card';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { Switch } from '@alga-psa/ui/components/Switch';
import { Input } from '@alga-psa/ui/components/Input';
import { RadioGroup } from '@alga-psa/ui/components/RadioGroup';
import { Label } from '@alga-psa/ui/components/Label';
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
  assignClientPortalVisibilityGroupToContact,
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

type VisibilityGroup = {
  group_id: string;
  client_id: string;
  name: string;
  description: string | null;
  ticket_scope: 'client' | 'contact';
  asset_scope: 'client' | 'contact';
  project_scope: 'client' | 'contact';
  limits_portal_visibility: boolean;
  board_ids: string[];
  board_count: number;
  assigned_contact_count: number;
};

type VisibilityContact = {
  contact_name_id: string;
  full_name: string;
  email: string | null;
  is_client_admin: boolean | null;
  portal_visibility_group_id: string | null;
};

const FULL_ACCESS_VALUE = '__full_access__';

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
  const [contacts, setContacts] = useState<VisibilityContact[]>([]);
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
  const [limitsPortal, setLimitsPortal] = useState(true);
  const [boardIds, setBoardIds] = useState<string[]>([]);
  const [assignments, setAssignments] = useState<Record<string, string | null>>({});

  const applyGroupsAndContacts = (groupRows: VisibilityGroup[], contactRows: VisibilityContact[]) => {
    setGroups(groupRows);
    setContacts(contactRows);
    setAssignments(
      contactRows.reduce<Record<string, string | null>>((acc, contact) => {
        acc[contact.contact_name_id] = contact.portal_visibility_group_id;
        return acc;
      }, {})
    );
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

    applyGroupsAndContacts(groupRows as VisibilityGroup[], contactRows as VisibilityContact[]);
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

      applyGroupsAndContacts(groupRows as VisibilityGroup[], contactRows as VisibilityContact[]);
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
          title: t('clientSettings.visibilityGroups.loadError', 'Unable to load contact group'),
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
      setLimitsPortal(group.limits_portal_visibility !== false);
    } catch (error) {
      console.error('Failed to load contact group', error);
      toast({
        variant: 'destructive',
        title: t('clientSettings.visibilityGroups.loadError', 'Unable to load contact group')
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

  const updateAssignment = async (contactId: string, selectedValue: string) => {
    const nextGroupId = selectedValue === FULL_ACCESS_VALUE ? null : selectedValue;
    const previousValue = assignments[contactId] ?? null;
    setAssignments((current) => ({
      ...current,
      [contactId]: nextGroupId
    }));

    try {
      setIsSaving(true);
      const result = await assignClientPortalVisibilityGroupToContact({
        contactId,
        groupId: nextGroupId
      });
      if (isReturnedActionError(result)) {
        setAssignments((current) => ({
          ...current,
          [contactId]: previousValue
        }));
        toast({
          variant: 'destructive',
          title: t('clientSettings.visibilityGroups.assignError', 'Unable to assign contact group'),
          description: getErrorMessage(result),
        });
        return;
      }
      await refreshGroupsAndContacts().catch((refreshError) => {
        console.error('Failed to refresh contact group counts after assignment update', refreshError);
      });
      toast({ title: t('clientSettings.visibilityGroups.assignSuccess', 'Contact group updated') });
    } catch (error) {
      console.error('Failed to assign contact group', error);
      setAssignments((current) => ({
        ...current,
        [contactId]: previousValue
      }));
      toast({
        variant: 'destructive',
        title: t('clientSettings.visibilityGroups.assignError', 'Unable to assign contact group')
      });
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div className="space-y-8">
      <Card>
        <CardHeader>
          <CardTitle>{t('clientSettings.visibilityGroups.title', 'Contact groups')}</CardTitle>
          <CardDescription>
            {t('clientSettings.visibilityGroups.description', 'Group your contacts and choose what each group sees in the client portal.')}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <form className="space-y-3" onSubmit={submitGroup}>
            <div>
              <Label htmlFor="vg-name">{t('clientSettings.visibilityGroups.nameLabel', 'Name')}</Label>
              <Input
                id="vg-name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                disabled={isSaving || isLoading}
              />
            </div>
            <div>
              <Label htmlFor="vg-desc">{t('clientSettings.visibilityGroups.descriptionLabel', 'Description')}</Label>
              <TextArea
                id="vg-desc"
                value={description}
                onChange={(event) => setDescription(event.target.value)}
                disabled={isSaving || isLoading}
                rows={2}
              />
            </div>
            <section className="space-y-3 border-t pt-3">
              <h4 className="text-sm font-semibold">{t('clientSettings.visibilityGroups.portalSection', 'Portal visibility')}</h4>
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
                  {t('clientSettings.visibilityGroups.limitOffNote', 'Members have full portal access.')}
                </p>
              )}
              {limitsPortal && (
                <>
                <div>
                  <Label>{t('clientSettings.visibilityGroups.boardLabel', 'Boards')}</Label>
                  <div className="mt-2 flex flex-col gap-2 rounded-md border p-3">
                    {boards.length > 0 ? (
                      boards.map((board) => {
                        if (!board.board_id) {
                          return null;
                        }

                        const boardId = board.board_id;
                        const checked = boardIds.includes(boardId);
                        return (
                          <label key={boardId} className="flex items-center gap-2 text-sm">
                            <input
                              id={`visibility-group-board-${boardId}`}
                              type="checkbox"
                              checked={checked}
                              disabled={isSaving || isLoading}
                              onChange={() => handleSelectBoards(boardId)}
                            />
                            <span>{board.board_name}</span>
                            {board.client_portal_visible === false && (
                              <span className="text-xs text-muted-foreground">
                                {t('clientSettings.visibilityGroups.boardHiddenFromPortal', 'Hidden from client portal')}
                              </span>
                            )}
                          </label>
                        );
                      })
                    ) : (
                      <p className="text-sm text-muted-foreground">
                        {t('clientSettings.visibilityGroups.noBoards', 'No boards are available')}
                      </p>
                    )}
                  </div>
                  {boardIds.length === 0 && (
                    <Alert id="visibility-group-no-boards-warning" variant="warning" className="mt-2">
                      <AlertDescription>
                        {t('clientSettings.visibilityGroups.noBoardsWarning', 'Members of this group will see no tickets in the client portal.')}
                      </AlertDescription>
                    </Alert>
                  )}
                </div>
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
            </section>
            <div className="flex gap-2">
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
            </div>
          </form>

          {isLoading ? (
            <p className="text-sm text-muted-foreground">{t('clientSettings.visibilityGroups.loading', 'Loading groups...')}</p>
          ) : groups.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t('clientSettings.visibilityGroups.empty', 'No contact groups yet.')}</p>
          ) : (
            <div className="space-y-2">
              {groups.map((group) => (
                <div key={group.group_id} className="rounded-md border p-3">
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <p className="font-medium">{group.name}</p>
                      {group.description ? <p className="text-sm text-muted-foreground">{group.description}</p> : null}
                      <p className="text-xs text-muted-foreground">
                        {group.limits_portal_visibility === false
                          ? t('clientSettings.visibilityGroups.portalVisibilityNotLimited', 'Portal visibility: not limited')
                          : <>{t('clientSettings.visibilityGroups.scopeSummary', {
                            defaultValue: 'Tickets: {{tickets}} · Devices: {{devices}} · Projects: {{projects}}',
                            tickets: t(group.ticket_scope === 'contact' ? 'clientSettings.visibilityGroups.scopeSummaryOwn' : 'clientSettings.visibilityGroups.scopeSummaryAll'),
                            devices: t(group.asset_scope === 'contact' ? 'clientSettings.visibilityGroups.scopeSummaryOwn' : 'clientSettings.visibilityGroups.scopeSummaryAll'),
                            projects: t(group.project_scope === 'contact' ? 'clientSettings.visibilityGroups.scopeSummaryOwn' : 'clientSettings.visibilityGroups.scopeSummaryAll'),
                          })} · {group.board_count} {t('clientSettings.visibilityGroups.boardCount', 'boards')}</>} · {group.assigned_contact_count} {t('clientSettings.visibilityGroups.assignmentCount', 'assigned contacts')}
                      </p>
                    </div>
                    <div className="flex gap-2">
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
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      <ConfirmationDialog
        id="visibility-group-delete-confirmation"
        isOpen={!!pendingDeleteGroupId}
        onClose={() => setPendingDeleteGroupId(null)}
        onConfirm={deleteGroup}
        title={t('clientSettings.visibilityGroups.deleteDialogTitle', 'Delete contact group')}
        message={(
          <div className="space-y-2">
            <p>{t('clientSettings.visibilityGroups.deleteConfirm', 'Delete this contact group?')}</p>
            {deleteImpact && deleteImpact.members.length > 0 && (
              <>
                <p>{t('clientSettings.visibilityGroups.deleteMembers', 'These contacts are removed from the group:')}</p>
                <ul id="visibility-group-delete-members" className="list-disc pl-5 max-h-40 overflow-y-auto">
                  {deleteImpact.members.map((member) => <li key={member.contact_name_id}>{member.full_name}</li>)}
                </ul>
                {deleteImpact.limitsPortalVisibility && (
                  <p>{t('clientSettings.visibilityGroups.deleteFullAccessNote', 'They go back to full portal access.')}</p>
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
          </div>
        )}
        confirmLabel={t('clientSettings.visibilityGroups.delete', 'Delete')}
        cancelLabel={t('clientSettings.visibilityGroups.cancel', 'Cancel')}
        isConfirming={isSaving}
      />

      <Card>
        <CardHeader>
          <CardTitle>{t('clientSettings.visibilityGroups.assignmentsTitle', 'Contact assignments')}</CardTitle>
          <CardDescription>{t('clientSettings.visibilityGroups.assignmentsDescription', 'Assign each contact a contact group or keep full access.')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-2">
          {isLoading ? (
            <p className="text-sm text-muted-foreground">{t('clientSettings.visibilityGroups.loading', 'Loading assignments...')}</p>
          ) : contacts.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t('clientSettings.visibilityGroups.noContacts', 'No contacts available.')}</p>
          ) : (
            contacts.map((contact) => (
              <div key={contact.contact_name_id} className="grid gap-1.5 rounded-md border p-3 sm:grid-cols-[1.6fr,2fr]">
                <div>
                  <p className="font-medium">{contact.full_name || contact.email}</p>
                  {contact.email ? <p className="text-xs text-muted-foreground">{contact.email}</p> : null}
                </div>
                <div>
                  <Label htmlFor={`assignment-${contact.contact_name_id}`}>
                    {t('clientSettings.visibilityGroups.assignmentLabel', 'Assigned group')}
                  </Label>
                  <select
                    id={`assignment-${contact.contact_name_id}`}
                    className="mt-1 h-9 w-full rounded-md border border-input bg-background px-3 py-2"
                    value={assignments[contact.contact_name_id] || FULL_ACCESS_VALUE}
                    onChange={(event) => void updateAssignment(contact.contact_name_id, event.target.value)}
                    disabled={isSaving || isLoading}
                  >
                    <option value={FULL_ACCESS_VALUE}>
                      {t('clientSettings.visibilityGroups.fullAccess', 'No group (full portal access)')}
                    </option>
                    {groups.map((group) => (
                      <option key={group.group_id} value={group.group_id}>
                        {group.name} ({group.limits_portal_visibility === false
                          ? t('clientSettings.visibilityGroups.notLimited', 'not limited')
                          : group.board_count})
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            ))
          )}
        </CardContent>
      </Card>
    </div>
  );
}
