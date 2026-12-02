'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import type { ColumnDefinition, IContactGroup } from '@alga-psa/types';
import {
  deleteContactGroup,
  getContactGroupById,
  getContactGroupsByClient,
} from '@alga-psa/clients/actions';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { Button } from '@alga-psa/ui/components/Button';
import { SearchInput } from '@alga-psa/ui/components/SearchInput';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@alga-psa/ui/components/Dialog';
import { PhoneText } from '@alga-psa/ui/components/PhoneText';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@alga-psa/ui/components/DropdownMenu';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { useTranslation, useFormatters } from '@alga-psa/ui/lib/i18n/client';
import { ContactGroupCreateDialog } from './ContactGroupCreateDialog';
import { ContactGroupMembersDialog } from './ContactGroupMembersDialog';
import { ChevronDown, ChevronRight, ExternalLink, MoreVertical, Users } from 'lucide-react';

interface ClientContactGroupsListProps {
  clientId: string;
  /** Default country for member phone display, from the parent client. */
  locationCountryCode?: string;
}

type GroupWithId = IContactGroup & { id: string };

const isActionErrorValue = (value: unknown): boolean =>
  isActionMessageError(value) || isActionPermissionError(value);

/**
 * The client's contact groups: one list row per group, expandable to its
 * members. The list itself costs the server one scoped group query plus one
 * batched member-count query; member rows are fetched only for rows the user
 * actually expands (cached per group for the session), so a client with forty
 * groups never pays forty member queries up front.
 */
const ClientContactGroupsList: React.FC<ClientContactGroupsListProps> = ({ clientId, locationCountryCode }) => {
  const { t } = useTranslation('msp/contacts');
  const { formatDate } = useFormatters();
  const [groups, setGroups] = useState<GroupWithId[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<'active' | 'inactive' | 'all'>('active');
  const [searchTerm, setSearchTerm] = useState('');
  // Expansion state: which row is open plus the members fetched for it. Only
  // one group is expanded at a time keeps the on-demand fetch honest.
  const [expandedGroupId, setExpandedGroupId] = useState<string | null>(null);
  const [membersByGroup, setMembersByGroup] = useState<Map<string, IContactGroup['members']>>(new Map());
  const [membersLoadingGroupId, setMembersLoadingGroupId] = useState<string | null>(null);
  // Quick view (read) and quick edit (add/remove members) share one fetched
  // group; the dialogs never re-query what expansion already has.
  const [quickViewGroup, setQuickViewGroup] = useState<IContactGroup | null>(null);
  const [editGroup, setEditGroup] = useState<IContactGroup | null>(null);
  const [isCreateOpen, setIsCreateOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<GroupWithId | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const [mutatingError, setMutatingError] = useState<string | null>(null);

  const refreshGroups = useCallback(async () => {
    try {
      const data = await getContactGroupsByClient(clientId, statusFilter === 'all');
      if (isActionErrorValue(data)) {
        setError(getErrorMessage(data));
        return;
      }
      setGroups((data as IContactGroup[]).map((group) => ({ ...group, id: group.group_id })));
      setError(null);
    } catch (err) {
      console.error('Error loading contact groups:', err);
      setError(t('clientContactGroupsList.errors.load', { defaultValue: 'Failed to load groups. Please try again.' }));
    }
  }, [clientId, statusFilter, t]);

  useEffect(() => {
    setLoading(true);
    setExpandedGroupId(null);
    refreshGroups().finally(() => setLoading(false));
  }, [refreshGroups]);

  const filteredGroups = useMemo(() => {
    const term = searchTerm.trim().toLowerCase();
    if (!term) return groups;
    return groups.filter((group) =>
      group.name.toLowerCase().includes(term)
      || (group.description ?? '').toLowerCase().includes(term)
      || (group.members ?? []).some((member) =>
        member.full_name.toLowerCase().includes(term) || (member.email ?? '').toLowerCase().includes(term)));
  }, [groups, searchTerm]);

  const loadMembers = useCallback(async (groupId: string): Promise<IContactGroup['members']> => {
    const cached = membersByGroup.get(groupId);
    if (cached) return cached;
    setMembersLoadingGroupId(groupId);
    try {
      const result = await getContactGroupById(groupId);
      if (isActionErrorValue(result)) throw new Error(getErrorMessage(result));
      const members = (result as IContactGroup).members ?? [];
      setMembersByGroup((prev) => new Map(prev).set(groupId, members));
      return members;
    } finally {
      setMembersLoadingGroupId(null);
    }
  }, [membersByGroup]);

  const handleToggleExpand = useCallback(async (groupId: string) => {
    if (expandedGroupId === groupId) {
      setExpandedGroupId(null);
      return;
    }
    setExpandedGroupId(groupId);
    try {
      await loadMembers(groupId);
    } catch (cause) {
      console.error('Error loading group members:', cause);
      setMutatingError(getErrorMessage(cause));
    }
  }, [expandedGroupId, loadMembers]);

  const openQuickView = useCallback(async (group: IContactGroup) => {
    try {
      const members = await loadMembers(group.group_id);
      setQuickViewGroup({ ...group, members });
    } catch (cause) {
      console.error('Error loading group members:', cause);
      setMutatingError(getErrorMessage(cause));
    }
  }, [loadMembers]);

  const openEdit = useCallback(async (group: IContactGroup) => {
    try {
      const members = await loadMembers(group.group_id);
      setMutatingError(null);
      setEditGroup({ ...group, members });
    } catch (cause) {
      console.error('Error loading group members:', cause);
      setMutatingError(getErrorMessage(cause));
    }
  }, [loadMembers]);

  const handleMembersChanged = useCallback((updated: IContactGroup) => {
    setEditGroup(updated);
    setMembersByGroup((prev) => new Map(prev).set(updated.group_id, updated.members ?? []));
    setGroups((prev) => prev.map((group) => (
      group.group_id === updated.group_id
        ? { ...group, member_count: updated.member_count }
        : group
    )));
  }, []);

  const handleDelete = useCallback(async () => {
    if (!deleteTarget) return;
    setIsDeleting(true);
    try {
      const result = await deleteContactGroup(deleteTarget.group_id);
      if (isActionErrorValue(result)) {
        setMutatingError(getErrorMessage(result));
        setDeleteTarget(null);
        return;
      }
      setDeleteTarget(null);
      refreshGroups();
    } catch (cause) {
      console.error('Error deleting contact group:', cause);
      setMutatingError(getErrorMessage(cause));
    } finally {
      setIsDeleting(false);
    }
  }, [deleteTarget, refreshGroups]);

  const columns: ColumnDefinition<GroupWithId>[] = [
    {
      title: '',
      dataIndex: 'group_id',
      id: 'expand',
      width: '4%',
      sortable: false,
      render: (value, record): React.ReactNode => (
        <Button
          variant="ghost"
          size="sm"
          id={`contact-group-expand-${record.group_id}`}
          className="h-7 w-7 p-0"
          aria-label={t('clientContactGroupsList.actions.expand', {
            defaultValue: expandedGroupId === record.group_id ? 'Collapse members' : 'Show members',
          })}
          onClick={(e) => { e.stopPropagation(); handleToggleExpand(record.group_id); }}
        >
          {expandedGroupId === record.group_id
            ? <ChevronDown className="h-4 w-4" />
            : <ChevronRight className="h-4 w-4" />}
        </Button>
      ),
    },
    {
      title: t('clientContactGroupsList.table.name', { defaultValue: 'Group name' }),
      dataIndex: 'name',
      width: '34%',
      render: (value, record): React.ReactNode => (
        <div className="flex items-center">
          <Users className="h-4 w-4 mr-2 text-[rgb(var(--color-primary-500))]" />
          <Link
            id={`client-contact-group-name-link-${record.group_id}`}
            href={`/msp/contacts/groups/${record.group_id}`}
            prefetch={false}
            className="text-[rgb(var(--color-primary-600))] hover:underline cursor-pointer"
          >
            {record.name}
          </Link>
          {record.is_inactive && (
            <span className="ml-2 rounded-full border px-2 py-0.5 text-xs">
              {t('common.states.inactive', { defaultValue: 'Inactive' })}
            </span>
          )}
        </div>
      ),
    },
    {
      title: t('clientContactGroupsList.table.members', { defaultValue: 'Members' }),
      dataIndex: 'member_count',
      width: '12%',
      render: (value, record): React.ReactNode => (
        <span>{record.member_count ?? 0}</span>
      ),
    },
    {
      title: t('clientContactGroupsList.table.created', { defaultValue: 'Created' }),
      dataIndex: 'created_at',
      width: '16%',
      render: (value, record): React.ReactNode => (
        <span>{record.created_at ? formatDate(record.created_at) : '—'}</span>
      ),
    },
    {
      title: t('clientContactGroupsList.table.description', { defaultValue: 'Description' }),
      dataIndex: 'description',
      width: '29%',
      render: (value, record): React.ReactNode => (
        record.description
          ? <span className="truncate text-[rgb(var(--color-text-600))]">{record.description}</span>
          : <span className="text-[rgb(var(--color-text-400))]">—</span>
      ),
    },
    {
      title: '',
      dataIndex: 'actions',
      id: 'actions',
      width: '5%',
      sortable: false,
      render: (value, record): React.ReactNode => (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              id={`contact-group-actions-menu-${record.group_id}`}
              size="sm"
              className="h-8 w-8 p-0"
              onClick={(e) => e.stopPropagation()}
            >
              <span className="sr-only">
                {t('clientContactGroupsList.actions.openMenu', { defaultValue: 'Open menu' })}
              </span>
              <MoreVertical className="h-4 w-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            className="min-w-[140px]"
          >
            <DropdownMenuItem
              id={`quick-view-contact-group-menu-item-${record.group_id}`}
              className="cursor-pointer hover:bg-[rgb(var(--color-border-100))]"
              onSelect={() => openQuickView(record)}
            >
              <ExternalLink size={14} className="mr-2" />
              {t('clientContactGroupsList.actions.quickView', { defaultValue: 'Quick View' })}
            </DropdownMenuItem>
            <DropdownMenuItem
              id={`edit-contact-group-menu-item-${record.group_id}`}
              className="cursor-pointer hover:bg-[rgb(var(--color-border-100))]"
              onSelect={() => openEdit(record)}
            >
              {t('clientContactGroupsList.actions.editGroup', { defaultValue: 'Edit group' })}
            </DropdownMenuItem>
            <DropdownMenuItem
              id={`delete-contact-group-menu-item-${record.group_id}`}
              className="cursor-pointer text-[rgb(var(--color-destructive))] hover:bg-[rgb(var(--color-border-100))]"
              onSelect={() => setDeleteTarget(record)}
            >
              {t('clientContactGroupsList.actions.deleteGroup', { defaultValue: 'Delete group' })}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ),
    },
  ];

  if (loading) {
    return (
      <div className="animate-pulse flex flex-col space-y-4 w-full">
        <div className="h-8 bg-[rgb(var(--color-border-100))] rounded w-1/4"></div>
        <div className="h-12 bg-[rgb(var(--color-border-100))] rounded w-full"></div>
        <div className="space-y-2">
          {[...Array(4)].map((_, i) => (
            <div key={i} className="h-10 bg-[rgb(var(--color-border-100))] rounded w-full"></div>
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <CustomSelect
            id="contact-group-status-filter"
            value={statusFilter}
            onValueChange={(value) => { setStatusFilter(value as 'active' | 'inactive' | 'all'); setExpandedGroupId(null); }}
            options={[
              { value: 'active', label: t('clientContactGroupsList.filter.active', { defaultValue: 'Active groups' }) },
              { value: 'inactive', label: t('clientContactGroupsList.filter.inactive', { defaultValue: 'Inactive groups' }) },
              { value: 'all', label: t('clientContactGroupsList.filter.all', { defaultValue: 'All groups' }) },
            ]}
          />
          <SearchInput
            id="client-contact-groups-search"
            placeholder={t('clientContactGroupsList.filter.searchPlaceholder', { defaultValue: 'Search groups...' })}
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            onClear={() => setSearchTerm('')}
            className="w-full"
            containerClassName="w-[220px]"
          />
        </div>
        <Button id="add-new-contact-group-btn" onClick={() => { setMutatingError(null); setIsCreateOpen(true); }}>
          {t('clientContactGroupsList.actions.addGroup', { defaultValue: 'Add group' })}
        </Button>
      </div>

      <DataTable
        id="client-contact-groups-list"
        data={filteredGroups}
        columns={columns}
        pagination={true}
        expandedRowRender={(record): React.ReactNode => {
          if (expandedGroupId !== record.group_id) return null;
          if (membersLoadingGroupId === record.group_id) {
            return <div className="text-sm text-[rgb(var(--color-text-500))]">{t('common.states.loading', { defaultValue: 'Loading...' })}</div>;
          }
          const members = membersByGroup.get(record.group_id);
          if (!members) return null;
          if (members.length === 0) {
            return <div className="text-sm text-[rgb(var(--color-text-500))]">{t('clientContactGroupsList.empty.members', { defaultValue: 'No members yet.' })}</div>;
          }
          return (
            <ul className="space-y-1">
              {members.map((member) => (
                <li key={member.contact_name_id} className="flex flex-wrap items-center gap-3 text-sm">
                  <Link
                    id={`client-contact-group-member-link-${record.group_id}-${member.contact_name_id}`}
                    href={`/msp/contacts/${member.contact_name_id}`}
                    prefetch={false}
                    className="text-[rgb(var(--color-primary-600))] hover:underline"
                  >
                    {member.full_name}
                  </Link>
                  {member.is_inactive && (
                    <span className="rounded-full border px-2 py-0.5 text-xs">{t('common.states.inactive', { defaultValue: 'Inactive' })}</span>
                  )}
                  <span className="text-[rgb(var(--color-text-600))]">{member.email || t('common.states.na', { defaultValue: 'N/A' })}</span>
                  <PhoneText value={member.default_phone_number ?? null} defaultCountry={locationCountryCode} fallback={t('common.states.na', { defaultValue: 'N/A' })} />
                </li>
              ))}
            </ul>
          );
        }}
      />

      {/* Quick view: who is in the group, right here — names, emails, phones. */}
      <Dialog isOpen={!!quickViewGroup} onClose={() => setQuickViewGroup(null)}>
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle>{quickViewGroup?.name}</DialogTitle>
          </DialogHeader>
          {quickViewGroup?.description && <p className="text-sm text-[rgb(var(--color-text-600))] mb-2">{quickViewGroup.description}</p>}
          <ul className="space-y-2 max-h-[50vh] overflow-y-auto">
            {(quickViewGroup?.members ?? []).map((member) => (
              <li key={member.contact_name_id} className="flex flex-wrap items-center gap-3 text-sm border-b border-[rgb(var(--color-border-100))] pb-2">
                <Link
                  id={`contact-group-quickview-member-${member.contact_name_id}`}
                  href={`/msp/contacts/${member.contact_name_id}`}
                  prefetch={false}
                  className="text-[rgb(var(--color-primary-600))] hover:underline"
                >
                  {member.full_name}
                </Link>
                {member.is_inactive && (
                  <span className="rounded-full border px-2 py-0.5 text-xs">{t('common.states.inactive', { defaultValue: 'Inactive' })}</span>
                )}
                <span className="text-[rgb(var(--color-text-600))]">{member.email || t('common.states.na', { defaultValue: 'N/A' })}</span>
                <PhoneText value={member.default_phone_number ?? null} defaultCountry={locationCountryCode} fallback={t('common.states.na', { defaultValue: 'N/A' })} />
              </li>
            ))}
            {(quickViewGroup?.members ?? []).length === 0 && (
              <li className="text-sm text-[rgb(var(--color-text-500))]">{t('clientContactGroupsList.empty.members', { defaultValue: 'No members yet.' })}</li>
            )}
          </ul>
        </DialogContent>
      </Dialog>

      {/* Quick edit: add members from this client's contact list, remove with the checkbox. */}
      <ContactGroupMembersDialog
        idPrefix="client-contact-group-list"
        group={editGroup}
        isOpen={!!editGroup}
        onClose={() => setEditGroup(null)}
        onChanged={handleMembersChanged}
      />

      <ContactGroupCreateDialog
        isOpen={isCreateOpen}
        clientId={clientId}
        error={mutatingError}
        onClose={() => setIsCreateOpen(false)}
        onCreated={async () => {
          setIsCreateOpen(false);
          await refreshGroups();
        }}
      />

      <ConfirmationDialog
        id="delete-contact-group-dialog"
        isOpen={!!deleteTarget}
        onClose={() => setDeleteTarget(null)}
        onConfirm={handleDelete}
        isConfirming={isDeleting}
        title={t('clientContactGroupsList.delete.title', { defaultValue: 'Delete group' })}
        message={t('clientContactGroupsList.delete.prompt', {
          defaultValue: 'Delete "{{name}}"? Members are not deleted, only the group and its membership.',
          name: deleteTarget?.name ?? '',
        })}
        confirmLabel={t('common.actions.delete', { defaultValue: 'Delete' })}
      />

      {mutatingError && !editGroup && !isCreateOpen && (
        <Alert variant="destructive">
          <AlertDescription>{mutatingError}</AlertDescription>
        </Alert>
      )}
    </div>
  );
};

export default ClientContactGroupsList;
