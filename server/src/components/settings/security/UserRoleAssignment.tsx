'use client';

// Auth-owned user role assignment UI.

import { useState, useEffect, useMemo } from 'react';
import { Button } from '@alga-psa/ui/components/Button';
import { Card, CardHeader, CardContent, CardTitle, CardDescription } from '@alga-psa/ui/components/Card';
import ViewSwitcher, { ViewSwitcherOption } from '@alga-psa/ui/components/ViewSwitcher';
import { SwitchWithLabel } from '@alga-psa/ui/components/SwitchWithLabel';
import { assignRoleToUser, removeRoleFromUser, getRoles } from '@alga-psa/users/lib/roleActions';
import { getUserRoles, getUserRolesBatch } from '@alga-psa/auth/actions/policyActions';
import { isManagedRole } from '@alga-psa/auth/lib/managedRoles';
import { ManagedRoleBadge } from '@alga-psa/auth/components/settings/policy/ManagedRoleNotice';
import { getAllUsers } from '@alga-psa/user-composition/actions/userQueryActions';
import { getUserAvatarUrlsBatchAction } from '@alga-psa/user-composition/actions/avatarActions';
import type { IRole, IUserWithRoles } from '@alga-psa/types';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import type { ColumnDefinition } from '@alga-psa/types';
import CustomSelect, { SelectOption } from '@alga-psa/ui/components/CustomSelect';
import { Tooltip } from '@alga-psa/ui/components/Tooltip';
import UserPicker from '@alga-psa/ui/components/UserPicker';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import toast from 'react-hot-toast';

type ViewMode = 'msp' | 'client';
const isReturnedActionError = (value: unknown) =>
  isActionMessageError(value) || isActionPermissionError(value);

// viewOptions is defined inside the component to access translations

export default function UserRoleAssignment() {
  const { t } = useTranslation(['msp/profile', 'msp/settings']);

  const viewOptions: ViewSwitcherOption<ViewMode>[] = [
    { value: 'msp', label: t('security.userRoles.viewSwitcher.msp') },
    { value: 'client', label: t('security.userRoles.viewSwitcher.clientPortal') },
  ];

  const [users, setUsers] = useState<IUserWithRoles[]>([]);
  const [roles, setRoles] = useState<IRole[]>([]);
  const [selectedUser, setSelectedUser] = useState<string>('');
  const [selectedRole, setSelectedRole] = useState<string>('');
  const [userRoles, setUserRoles] = useState<{ [key: string]: IRole[] }>({});
  const [viewMode, setViewMode] = useState<ViewMode>('msp');
  const [showInactiveUsers, setShowInactiveUsers] = useState<boolean>(false);

  useEffect(() => {
    fetchUsers();
    fetchRoles();
  }, []);

  const fetchUsers = async () => {
    try {
      const fetchedUsers = await getAllUsers();
      setUsers(fetchedUsers);
      if (fetchedUsers.length > 0) {
        const rolesByUser = await getUserRolesBatch(fetchedUsers.map(u => u.user_id));
        setUserRoles(rolesByUser);
      } else {
        setUserRoles({});
      }
    } catch (error) {
      console.error('Error fetching users:', error);
    }
  };

  const fetchRoles = async () => {
    const fetchedRoles = await getRoles();
    // Sort roles alphabetically by role_name
    const sortedRoles = fetchedRoles.sort((a, b) => a.role_name.localeCompare(b.role_name));
    setRoles(sortedRoles);
  };

  const fetchUserRoles = async (userId: string) => {
    const fetchedUserRoles = await getUserRoles(userId);
    setUserRoles(prevUserRoles => ({ ...prevUserRoles, [userId]: fetchedUserRoles }));
  };

  const handleAssignRole = async () => {
    if (selectedUser && selectedRole) {
      try {
        const result = await assignRoleToUser(selectedUser, selectedRole);
        if (isReturnedActionError(result)) {
          toast.error(getErrorMessage(result));
          return;
        }
        await fetchUserRoles(selectedUser);
        // Reset selections
        setSelectedUser('');
        setSelectedRole('');
        toast.success(t('security.userRoles.messages.success.roleAssigned'));
      } catch (error) {
        console.error('Error assigning role:', error);
        const isPermissionError = error instanceof Error && error.message.toLowerCase().includes('permission denied');
        toast.error(isPermissionError
          ? t('security.userRoles.messages.error.permissionDenied')
          : t('security.userRoles.messages.error.assignFailed'));
      }
    }
  };

  const handleRemoveRole = async (userId: string, roleId: string) => {
    try {
      const result = await removeRoleFromUser(userId, roleId);
      if (isReturnedActionError(result)) {
        toast.error(getErrorMessage(result));
        return;
      }
      await fetchUserRoles(userId);
      toast.success(t('security.userRoles.messages.success.roleRemoved'));
    } catch (error) {
      console.error('Error removing role:', error);
      const isPermissionError = error instanceof Error && error.message.toLowerCase().includes('permission denied');
      toast.error(isPermissionError
        ? t('security.userRoles.messages.error.permissionDenied')
        : t('security.userRoles.messages.error.removeFailed'));
    }
  };

  // Filter users based on view mode and inactive status
  const filteredUsers = useMemo(() => {
    let filtered = users;

    // Filter by user roles based on view mode
    // A user should appear in a view if they have at least one role for that portal
    filtered = filtered.filter(user => {
      const userRoleList = userRoles[user.user_id] || [];
      if (viewMode === 'msp') {
        // Show users who have at least one MSP role
        return userRoleList.some(role => role.msp);
      } else {
        // Show users who have at least one client portal role
        return userRoleList.some(role => role.client);
      }
    });

    // Filter out inactive users unless showInactiveUsers is true
    if (!showInactiveUsers) {
      filtered = filtered.filter(user => !user.is_inactive);
    }

    return filtered;
  }, [users, viewMode, showInactiveUsers, userRoles]);

  // Filter roles based on view mode
  const filteredRoles = useMemo(() => {
    return roles.filter(role => viewMode === 'msp' ? role.msp : role.client);
  }, [roles, viewMode]);

  // Filter user roles to only show relevant roles for current view
  const getFilteredUserRoles = (userId: string) => {
    const roles = userRoles[userId] || [];
    return roles.filter(role => viewMode === 'msp' ? role.msp : role.client);
  };

  const columns: ColumnDefinition<IUserWithRoles>[] = [
    {
      title: t('security.userRoles.table.user'),
      dataIndex: 'username',
      render: (_, record) => {
        const displayName = `${record.first_name || ''} ${record.last_name || ''}`.trim()
          || record.username
          || t('security.userRoles.unnamedUser', { defaultValue: 'Unnamed User' });
        return (
          <div className="flex items-center gap-2">
            <span>{displayName}</span>
            {record.is_inactive && (
              <span className="text-xs text-[rgb(var(--color-text-500))]">{t('security.userRoles.inactiveTag')}</span>
            )}
          </div>
        );
      },
    },
    {
      title: t('security.userRoles.table.email'),
      dataIndex: 'email',
    },
    {
      title: t('security.userRoles.table.roles'),
      dataIndex: 'user_id',
      render: (userId) => {
        const roles = getFilteredUserRoles(userId);
        return roles.map(role => role.role_name).join(', ') || t('security.userRoles.noRolesAssigned');
      },
    },
    {
      title: t('security.userRoles.table.actions'),
      id: 'role_actions',
      dataIndex: 'user_id',
      sortable: false,
      width: '20%',
      render: (userId) => {
        const roles = getFilteredUserRoles(userId);
        // Counted over every portal: the server refuses only the removal that
        // would leave the user with no role at all.
        const isOnlyRole = (userRoles[userId] || []).length === 1;
        return (
          <div className="flex gap-2 flex-wrap">
            {roles.map((role) => {
              // A capability-owned role is shown read-only; only its owner removes it.
              if (isManagedRole(role)) {
                return (
                  <span key={role.role_id} className="flex items-center gap-2 text-sm">
                    {role.role_name}
                    <ManagedRoleBadge role={role} />
                  </span>
                );
              }
              const removeButton = (
                <Button
                  id={`remove-role-${userId}-${role.role_id}-btn`}
                  key={role.role_id}
                  variant="destructive"
                  size="sm"
                  className={isOnlyRole ? 'cursor-not-allowed opacity-50' : undefined}
                  aria-disabled={isOnlyRole || undefined}
                  onClick={(e) => {
                    if (isOnlyRole) {
                      e.preventDefault();
                      e.stopPropagation();
                      return;
                    }
                    handleRemoveRole(userId, role.role_id);
                  }}
                >
                  {t('security.userRoles.removeRole', { role: role.role_name })}
                </Button>
              );
              return isOnlyRole
                ? (
                  <Tooltip key={role.role_id} content={t('msp/settings:errors.roles.lastRole')}>
                    {removeButton}
                  </Tooltip>
                )
                : removeButton;
            })}
          </div>
        );
      },
    },
  ];

  const roleOptions = filteredRoles.map((role): SelectOption => ({
    value: role.role_id,
    label: role.role_name
  }));

  return (
    <Card>
      <CardHeader>
        <div className="flex items-center justify-between">
          <div>
            <CardTitle>{t('security.userRoles.title')}</CardTitle>
            <CardDescription>
              {viewMode === 'msp' ? t('security.userRoles.description.msp') : t('security.userRoles.description.client')}
            </CardDescription>
          </div>
          <div className="flex items-center gap-4">
            <SwitchWithLabel
              label={t('security.userRoles.showInactive')}
              checked={showInactiveUsers}
              onCheckedChange={setShowInactiveUsers}
            />
            <ViewSwitcher
              currentView={viewMode}
              onChange={setViewMode}
              options={viewOptions}
            />
          </div>
        </div>
      </CardHeader>
      <CardContent>
        <div className="flex flex-col gap-4">
          <div className="flex items-end gap-3 p-4 bg-[rgb(var(--color-border-50))] rounded-lg">
            <UserPicker
              value={selectedUser}
              onValueChange={setSelectedUser}
              users={filteredUsers}
              getUserAvatarUrlsBatch={getUserAvatarUrlsBatchAction}
              label={t('security.userRoles.fields.selectUser')}
              buttonWidth="fit"
              userTypeFilter={viewMode === 'client' ? 'client' : 'internal'}
            />
            <div>
              <h5 className="font-bold mb-1">{t('security.userRoles.fields.selectRole')}</h5>
              <CustomSelect
                value={selectedRole}
                onValueChange={setSelectedRole}
                options={roleOptions}
                placeholder={t('security.userRoles.fields.selectRole')}
              />
            </div>
            <Button 
              id="assign-role-btn" 
              onClick={handleAssignRole}
              disabled={!selectedUser || !selectedRole}
            >
              {t('security.userRoles.actions.assignRole')}
            </Button>
          </div>

          {filteredUsers.length === 0 ? (
            <div className="text-center py-8 text-[rgb(var(--color-text-500))]">
              {t('security.userRoles.emptyState.noUsers', {
                type: viewMode === 'msp'
                  ? t('security.userRoles.viewSwitcher.msp', { defaultValue: 'MSP' })
                  : t('security.userRoles.viewSwitcher.clientPortal', { defaultValue: 'Client Portal' }),
              })}
              {!showInactiveUsers && ` ${t('security.userRoles.emptyState.inactiveHidden')}`}
            </div>
          ) : (
            <DataTable
              id="user-role-assignment-table"
              data={filteredUsers}
              columns={columns}
              pagination={false}
              pageSize={999} // Show all users
            />
          )}
        </div>
      </CardContent>
    </Card>
  );
}
