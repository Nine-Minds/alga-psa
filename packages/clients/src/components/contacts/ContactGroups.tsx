'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import type { IContactGroup } from '@alga-psa/types';
import {
  deleteContactGroup,
  getContactGroupById,
} from '@alga-psa/clients/actions';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { Button } from '@alga-psa/ui/components/Button';
import { SearchInput } from '@alga-psa/ui/components/SearchInput';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@alga-psa/ui/components/Dialog';
import { ClientNameCell } from '@alga-psa/ui/components/ClientNameCell';
import { PhoneText } from '@alga-psa/ui/components/PhoneText';
import { ContactGroupCreateDialog } from './ContactGroupCreateDialog';
import { ContactGroupMembersDialog } from './ContactGroupMembersDialog';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { useTranslation, useFormatters } from '@alga-psa/ui/lib/i18n/client';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@alga-psa/ui/components/DropdownMenu';
import { ChevronDown, ChevronRight, ExternalLink, MoreVertical, Users } from 'lucide-react';

interface ContactGroupsProps {
  initialGroups: IContactGroup[];
  /** True when a parent shell (the Individuals/Groups tabs) already shows the heading. */
  hideHeading?: boolean;
  /** True when the parent shell owns the page padding. */
  contained?: boolean;
}

type GroupWithId = IContactGroup & { id: string };

const isActionErrorValue = (value: unknown): boolean =>
  isActionMessageError(value) || isActionPermissionError(value);

/**
 * The sidebar Groups screen: every contact group the caller can see, across
 * all clients. The page seeds the first render from a server action; member
 * rows are fetched on demand only for the row the user expands (cached per
 * group), and quick view reuses that cache instead of re-querying.
 */
export default function ContactGroups({ initialGroups, hideHeading = false, contained = false }: ContactGroupsProps) {
  const { t } = useTranslation('msp/contacts');
  const { formatDate } = useFormatters();
  const [groups, setGroups] = useState<GroupWithId[]>(() =>
    initialGroups.map((group) => ({ ...group, id: group.group_id })));
  const [statusFilter, setStatusFilter] = useState<'active' | 'inactive' | 'all'>('active');
  const [searchTerm, setSearchTerm] = useState('');
  const [expandedGroupId, setExpandedGroupId] = useState<string | null>(null);
  const [membersByGroup, setMembersByGroup] = useState<Map<string, IContactGroup['members']>>(new Map());
  const [membersLoadingGroupId, setMembersLoadingGroupId] = useState<string | null>(null);
  const [quickViewGroup, setQuickViewGroup] = useState<IContactGroup | null>(null);
  const [editGroup, setEditGroup] = useState<IContactGroup | null>(null);
  const [isCreateOpen, setIsCreateOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<GroupWithId | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const [mutatingError, setMutatingError] = useState<string | null>(null);

  const filteredGroups = useMemo(() => {
    const term = searchTerm.trim().toLowerCase();
    const statusMatched = groups.filter((group) => {
      if (statusFilter === 'all') return true;
      return statusFilter === 'inactive' ? group.is_inactive : !group.is_inactive;
    });
    if (!term) return statusMatched;
    return statusMatched.filter((group) =>
      group.name.toLowerCase().includes(term)
      || (group.description ?? '').toLowerCase().includes(term)
      || (group.client_name ?? '').toLowerCase().includes(term));
  }, [groups, searchTerm, statusFilter]);

  const replaceGroup = useCallback((updated: IContactGroup) => {
    setGroups((prev) => prev.map((g) => (g.group_id === updated.group_id ? { ...updated, id: updated.group_id } : g)));
  }, []);

  const dropGroup = useCallback((groupId: string) => {
    setGroups((prev) => prev.filter((g) => g.group_id !== groupId));
  }, []);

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
    replaceGroup(updated);
    setMembersByGroup((prev) => new Map(prev).set(updated.group_id, updated.members ?? []));
    setEditGroup(updated);
  }, [replaceGroup]);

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
      dropGroup(deleteTarget.group_id);
      setDeleteTarget(null);
    } catch (cause) {
      console.error('Error deleting contact group:', cause);
      setMutatingError(getErrorMessage(cause));
    } finally {
      setIsDeleting(false);
    }
  }, [deleteTarget, dropGroup]);

  const columns = useMemo(() => [
    {
      title: '',
      dataIndex: 'group_id',
      id: 'expand',
      width: '4%',
      sortable: false,
      render: (value: unknown, record: GroupWithId): React.ReactNode => (
        <Button
          variant="ghost"
          size="sm"
          id={`contact-groups-expand-${record.group_id}`}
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
      width: '30%',
      render: (value: unknown, record: GroupWithId): React.ReactNode => (
        <div className="flex items-center">
          <Users className="h-4 w-4 mr-2 text-[rgb(var(--color-primary-500))]" />
          <Link
            id={`contact-groups-name-link-${record.group_id}`}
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
      width: '10%',
      render: (value: unknown, record: GroupWithId): React.ReactNode => <span>{record.member_count ?? 0}</span>,
    },
    {
      title: t('clientContactGroupsList.table.created', { defaultValue: 'Created' }),
      dataIndex: 'created_at',
      width: '14%',
      render: (value: unknown, record: GroupWithId): React.ReactNode => (
        <span>{record.created_at ? formatDate(record.created_at) : '—'}</span>
      ),
    },
    {
      title: t('clientContactGroupsList.table.client', { defaultValue: 'Client' }),
      dataIndex: 'client_name',
      width: '27%',
      render: (value: unknown, record: GroupWithId): React.ReactNode => (
        <ClientNameCell clientId={record.client_id} clientName={record.client_name ?? null} logoUrl={record.client_logo_url ?? null} />
      ),
    },
    {
      title: '',
      dataIndex: 'actions',
      id: 'actions',
      width: '5%',
      sortable: false,
      render: (value: unknown, record: GroupWithId): React.ReactNode => (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              id={`contact-groups-actions-menu-${record.group_id}`}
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
  ], [expandedGroupId, formatDate, handleToggleExpand, openEdit, openQuickView, t]);

  return (
    <div className={contained ? 'px-6 pb-6' : 'p-6'}>
      <div className="flex justify-between items-center mb-4">
        {hideHeading
          ? <span aria-hidden="true" />
          : <h1 className="text-2xl font-bold">{t('contactGroupsPage.heading', { defaultValue: 'Groups' })}</h1>}
        <Button id="add-new-contact-group-btn" onClick={() => { setMutatingError(null); setIsCreateOpen(true); }}>
          {t('clientContactGroupsList.actions.addGroup', { defaultValue: 'Add group' })}
        </Button>
      </div>
      {mutatingError && !editGroup && !isCreateOpen && (
        <Alert variant="destructive" className="mb-4">
          <AlertDescription>{mutatingError}</AlertDescription>
        </Alert>
      )}
      <div className="bg-[rgb(var(--color-card))] shadow rounded-lg p-4">
        <div className="flex flex-wrap items-center gap-2 mb-4">
          <CustomSelect
            id="contact-groups-status-filter"
            value={statusFilter}
            onValueChange={(value) => { setStatusFilter(value as 'active' | 'inactive' | 'all'); setExpandedGroupId(null); }}
            options={[
              { value: 'active', label: t('clientContactGroupsList.filter.active', { defaultValue: 'Active groups' }) },
              { value: 'inactive', label: t('clientContactGroupsList.filter.inactive', { defaultValue: 'Inactive groups' }) },
              { value: 'all', label: t('clientContactGroupsList.filter.all', { defaultValue: 'All groups' }) },
            ]}
            className="min-w-[180px]"
          />
          <SearchInput
            id="contact-groups-search"
            placeholder={t('contactGroupsPage.searchPlaceholder', { defaultValue: 'Search groups and clients...' })}
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            onClear={() => setSearchTerm('')}
            className="w-64"
          />
        </div>
        <DataTable
          id="contact-groups-list"
          data={filteredGroups}
          columns={columns}
          pagination={true}
          expandedRowRender={(record: GroupWithId): React.ReactNode => {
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
                      id={`contact-groups-member-link-${record.group_id}-${member.contact_name_id}`}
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
                    <PhoneText value={member.default_phone_number ?? null} fallback={t('common.states.na', { defaultValue: 'N/A' })} />
                  </li>
                ))}
              </ul>
            );
          }}
        />
      </div>

      {/* Quick view: names, emails and phones of the group's members. */}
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
                  id={`contact-groups-quickview-member-${member.contact_name_id}`}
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
                <PhoneText value={member.default_phone_number ?? null} fallback={t('common.states.na', { defaultValue: 'N/A' })} />
              </li>
            ))}
            {(quickViewGroup?.members ?? []).length === 0 && (
              <li className="text-sm text-[rgb(var(--color-text-500))]">{t('clientContactGroupsList.empty.members', { defaultValue: 'No members yet.' })}</li>
            )}
          </ul>
        </DialogContent>
      </Dialog>

      <ContactGroupMembersDialog
        idPrefix="contact-groups-list"
        group={editGroup}
        isOpen={!!editGroup}
        onClose={() => setEditGroup(null)}
        onChanged={handleMembersChanged}
      />

      <ContactGroupCreateDialog
        isOpen={isCreateOpen}
        error={mutatingError}
        onClose={() => setIsCreateOpen(false)}
        onCreated={(created) => {
          setIsCreateOpen(false);
          setGroups((prev) => [{ ...created, id: created.group_id }, ...prev]);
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
    </div>
  );
}
