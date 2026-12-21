'use client';

import React, { useCallback, useMemo, useState } from 'react';
import Link from 'next/link';
import { ChevronDown, ChevronRight, ExternalLink, MoreVertical, Pencil, Trash2 } from 'lucide-react';
import type { ColumnDefinition, IContactGroup } from '@alga-psa/types';
import { deleteContactGroup, getContactGroupById } from '@alga-psa/clients/actions';
import { useClientDrawer } from '@alga-psa/ui';
import { Button } from '@alga-psa/ui/components/Button';
import { ClientNameCell } from '@alga-psa/ui/components/ClientNameCell';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import ContactGroupAvatar from '@alga-psa/ui/components/ContactGroupAvatar';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@alga-psa/ui/components/DropdownMenu';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { isPlainLeftClick } from '@alga-psa/ui/lib/plainLeftClick';
import { ContactGroupInactiveBadge, ContactGroupMembersTable } from './ContactGroupMembersTable';
import { useContactGroupDrawers } from './useContactGroupDrawers';

const isActionError = (value: unknown): boolean =>
  isActionMessageError(value) || isActionPermissionError(value);

type GroupRow = IContactGroup & { id: string };

interface ContactGroupsTableProps {
  /** Prefix for element ids, so the sidebar and client-tab tables stay distinct. */
  idPrefix: string;
  /** Already filtered by the caller. */
  groups: IContactGroup[];
  /** Cross-client lists show the client; a client's own tab shows the description instead. */
  showClientColumn?: boolean;
  defaultCountry?: string;
  onGroupChanged: (group: IContactGroup) => void;
  onGroupDeleted: (groupId: string) => void;
  onError: (message: string | null) => void;
}

/**
 * The contact-group list both the Contacts → Groups screen and a client's
 * Groups tab render. Members load only for the row the user expands (cached
 * per group); quick view and edit open in the shared drawer like contacts.
 */
export function ContactGroupsTable({
  idPrefix,
  groups,
  showClientColumn = false,
  defaultCountry,
  onGroupChanged,
  onGroupDeleted,
  onError,
}: ContactGroupsTableProps) {
  const { t } = useTranslation('msp/contacts');
  const { formatDate } = useFormatters();
  const { openQuickView, openEdit } = useContactGroupDrawers();
  const clientDrawer = useClientDrawer();
  const [expandedGroupId, setExpandedGroupId] = useState<string | null>(null);
  const [membersByGroup, setMembersByGroup] = useState<Map<string, IContactGroup['members']>>(new Map());
  const [membersLoadingGroupId, setMembersLoadingGroupId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<IContactGroup | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);

  const rows = useMemo<GroupRow[]>(() => groups.map((group) => ({ ...group, id: group.group_id })), [groups]);

  const handleChanged = useCallback((group: IContactGroup) => {
    if (group.members) {
      setMembersByGroup((prev) => new Map(prev).set(group.group_id, group.members));
    }
    onGroupChanged(group);
  }, [onGroupChanged]);

  const drawerOptions = useMemo(
    () => ({ onChanged: handleChanged, canManage: true, defaultCountry }),
    [defaultCountry, handleChanged],
  );

  const handleToggleExpand = useCallback(async (groupId: string) => {
    if (expandedGroupId === groupId) {
      setExpandedGroupId(null);
      return;
    }
    setExpandedGroupId(groupId);
    if (membersByGroup.has(groupId)) return;
    setMembersLoadingGroupId(groupId);
    try {
      const result = await getContactGroupById(groupId);
      if (isActionError(result)) throw new Error(getErrorMessage(result));
      setMembersByGroup((prev) => new Map(prev).set(groupId, (result as IContactGroup).members ?? []));
    } catch (cause) {
      console.error('Error loading group members:', cause);
      onError(getErrorMessage(cause));
    } finally {
      setMembersLoadingGroupId(null);
    }
  }, [expandedGroupId, membersByGroup, onError]);

  const handleDelete = useCallback(async () => {
    if (!deleteTarget) return;
    setIsDeleting(true);
    try {
      const result = await deleteContactGroup(deleteTarget.group_id);
      if (isActionError(result)) {
        onError(getErrorMessage(result));
        return;
      }
      onGroupDeleted(deleteTarget.group_id);
    } catch (cause) {
      console.error('Error deleting contact group:', cause);
      onError(getErrorMessage(cause));
    } finally {
      setIsDeleting(false);
      setDeleteTarget(null);
    }
  }, [deleteTarget, onError, onGroupDeleted]);

  const columns = useMemo<ColumnDefinition<GroupRow>[]>(() => [
    {
      title: '',
      dataIndex: 'group_id',
      id: 'expand',
      width: '4%',
      sortable: false,
      render: (_value, record) => (
        <Button
          variant="ghost"
          size="sm"
          id={`${idPrefix}-expand-${record.group_id}`}
          className="h-7 w-7 p-0"
          aria-expanded={expandedGroupId === record.group_id}
          aria-label={expandedGroupId === record.group_id
            ? t('clientContactGroupsList.actions.collapse', { defaultValue: 'Collapse members' })
            : t('clientContactGroupsList.actions.expand', { defaultValue: 'Show members' })}
          onClick={(e) => { e.stopPropagation(); void handleToggleExpand(record.group_id); }}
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
      width: showClientColumn ? '30%' : '34%',
      render: (_value, record) => (
        <div className="flex min-w-0 items-center gap-2">
          <ContactGroupAvatar
            groupId={record.group_id}
            groupName={record.name}
            avatarUrl={record.avatarUrl ?? null}
            size="sm"
          />
          <Link
            id={`${idPrefix}-name-link-${record.group_id}`}
            href={`/msp/contacts/groups/${record.group_id}`}
            prefetch={false}
            className="truncate text-[rgb(var(--color-primary-600))] hover:underline"
          >
            {record.name}
          </Link>
          {record.is_inactive ? <ContactGroupInactiveBadge /> : null}
        </div>
      ),
    },
    {
      title: t('clientContactGroupsList.table.members', { defaultValue: 'Members' }),
      dataIndex: 'member_count',
      width: '10%',
      render: (_value, record) => <span>{record.member_count ?? 0}</span>,
    },
    {
      title: t('clientContactGroupsList.table.created', { defaultValue: 'Created' }),
      dataIndex: 'created_at',
      width: '14%',
      render: (_value, record) => <span>{record.created_at ? formatDate(record.created_at) : '—'}</span>,
    },
    showClientColumn
      ? {
        title: t('clientContactGroupsList.table.client', { defaultValue: 'Client' }),
        dataIndex: 'client_name',
        width: '33%',
        render: (_value, record) => {
          const clientId = record.client_id;
          if (!clientId) {
            return <ClientNameCell clientName={record.client_name ?? null} />;
          }
          return (
            <ClientNameCell clientId={clientId} clientName={record.client_name ?? null} logoUrl={record.client_logo_url ?? null}>
              {/* Plain click opens the client drawer; modified and middle clicks open the client page. */}
              <Link
                id={`${idPrefix}-client-link-${record.group_id}`}
                href={`/msp/clients/${clientId}`}
                prefetch={false}
                onClick={(e) => {
                  if (!clientDrawer || !isPlainLeftClick(e)) return;
                  e.preventDefault();
                  clientDrawer.openClientDrawer(clientId);
                }}
                className="truncate text-[rgb(var(--color-primary-600))] hover:underline"
              >
                {record.client_name}
              </Link>
            </ClientNameCell>
          );
        },
      }
      : {
        title: t('clientContactGroupsList.table.description', { defaultValue: 'Description' }),
        dataIndex: 'description',
        width: '33%',
        render: (_value, record) => (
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
      render: (_value, record) => (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              id={`${idPrefix}-actions-menu-${record.group_id}`}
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
          <DropdownMenuContent align="end" className="min-w-[140px]">
            <DropdownMenuItem
              id={`quick-view-contact-group-menu-item-${record.group_id}`}
              className="cursor-pointer"
              onSelect={() => void openQuickView(record.group_id, drawerOptions)}
            >
              <ExternalLink size={14} className="mr-2" />
              {t('clientContactGroupsList.actions.quickView', { defaultValue: 'Quick View' })}
            </DropdownMenuItem>
            <DropdownMenuItem
              id={`edit-contact-group-menu-item-${record.group_id}`}
              className="cursor-pointer"
              onSelect={() => void openEdit(record.group_id, drawerOptions)}
            >
              <Pencil size={14} className="mr-2" />
              {t('clientContactGroupsList.actions.editGroup', { defaultValue: 'Edit group' })}
            </DropdownMenuItem>
            <DropdownMenuItem
              id={`delete-contact-group-menu-item-${record.group_id}`}
              className="cursor-pointer text-[rgb(var(--color-destructive))]"
              onSelect={() => setDeleteTarget(record)}
            >
              <Trash2 size={14} className="mr-2" />
              {t('clientContactGroupsList.actions.deleteGroup', { defaultValue: 'Delete group' })}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ),
    },
  ], [clientDrawer, drawerOptions, expandedGroupId, formatDate, handleToggleExpand, idPrefix, openEdit, openQuickView, showClientColumn, t]);

  return (
    <>
      <DataTable
        id={`${idPrefix}-list`}
        data={rows}
        columns={columns}
        pagination={true}
        expandedRowRender={(record: GroupRow): React.ReactNode => {
          if (expandedGroupId !== record.group_id) return null;
          if (membersLoadingGroupId === record.group_id) {
            return <div className="text-sm text-[rgb(var(--color-text-500))]">{t('common.states.loading', { defaultValue: 'Loading...' })}</div>;
          }
          const members = membersByGroup.get(record.group_id);
          if (!members) return null;
          return (
            <ContactGroupMembersTable
              id={`${idPrefix}-members-${record.group_id}`}
              members={members}
              defaultCountry={defaultCountry}
            />
          );
        }}
      />
      <ConfirmationDialog
        id={`${idPrefix}-delete-dialog`}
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
    </>
  );
}
