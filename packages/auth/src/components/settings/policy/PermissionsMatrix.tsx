'use client';

// Auth-owned permissions matrix UI.

import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { SettingsRow, SettingsSection } from '@alga-psa/ui/components/SettingsSection';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { selectFilter } from '@alga-psa/ui/components/ListFilters';
import { ListFilterToolbar } from '@alga-psa/ui/components/ListFilterToolbar';
import { useAddressView } from '@alga-psa/ui/hooks/useAddressView';
import { useListController } from '@alga-psa/ui/hooks/useListController';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { Tooltip } from '@alga-psa/ui/components/Tooltip';
import ViewSwitcher, { ViewSwitcherOption } from '@alga-psa/ui/components/ViewSwitcher';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { ColumnDefinition } from '@alga-psa/types';
import { Button } from '@alga-psa/ui/components/Button';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import { 
  getPermissions, 
  getInspectableRoles, 
  getRolePermissions, 
  assignPermissionToRole, 
  removePermissionFromRole 
} from '../../../actions/policyActions';
import { IPermission, IRole } from '@alga-psa/types';
import toast from 'react-hot-toast';
import {
  handleError,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { isManagedRole } from '../../../lib/managedRoles';
import { isPermissionEditLocked } from '../../../lib/permissionEditPolicy';
import { ManagedRoleNotice } from './ManagedRoleNotice';

type ViewMode = 'msp' | 'client';

const buildViewOptions = (
  t: (key: string, options: Record<string, unknown> & { defaultValue: string }) => string,
): ViewSwitcherOption<ViewMode>[] => [
  // 'MSP' is an acronym, identical in every shipped locale.
  { value: 'msp', label: 'MSP' },
  { value: 'client', label: t('permissions.views.clientPortal', { defaultValue: 'Client portal' }) },
];

const isReturnedActionError = (value: unknown) =>
  isActionMessageError(value) || isActionPermissionError(value);

interface PermissionRow {
  resource: string;
  create?: IPermission;
  read?: IPermission;
  update?: IPermission;
  delete?: IPermission;
  specialActions: IPermission[];
}

interface RolePermissionRow {
  role_id: string;
  role_name: string;
  create?: IPermission;
  read?: IPermission;
  update?: IPermission;
  delete?: IPermission;
  specialActions: IPermission[];
  rolePermissions: string[];
}

export default function PermissionsMatrix() {
  const { t } = useTranslation('msp/settings');
  const resourceLabel = useCallback((resource: string) => resource === 'service_summary_report'
    ? t('permissions.resources.service_summary_report', { defaultValue: 'Service summary report' })
    : resource.replace(/_/g, ' ').replace(/\b\w/g, l => l.toUpperCase()), [t]);
  const permissionDescription = (permission: IPermission) =>
    permission.resource === 'service_summary_report' && permission.action === 'read'
      ? t('permissions.descriptions.service_summary_report.read', { defaultValue: 'See the Service summary report in the client portal' })
      : permission.description;
  // Fetchers read the latest translator through a ref so a new `t` (namespace load,
  // language switch) never re-triggers them and reset the saved-permission baseline.
  const tRef = useRef(t);
  tRef.current = t;
  const [permissions, setPermissions] = useState<IPermission[]>([]);
  const [roles, setRoles] = useState<IRole[]>([]);
  const [rolePermissions, setRolePermissions] = useState<string[]>([]);
  const [viewMode, setViewMode] = useAddressView<ViewMode>('perms.view', ['msp', 'client']);
  const [expandedRows, setExpandedRows] = useState<Set<string>>(new Set());
  const [isUpdating, setIsUpdating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pendingChanges, setPendingChanges] = useState<Map<string, Map<string, boolean>>>(new Map());
  const [isSaving, setIsSaving] = useState(false);
  const [showConfirmDialog, setShowConfirmDialog] = useState(false);
  const [allRolePermissions, setAllRolePermissions] = useState<Map<string, string[]>>(new Map());
  const [originalRolePermissions, setOriginalRolePermissions] = useState<Map<string, string[]>>(new Map());

  // Standard CRUD actions
  const standardActions = ['create', 'read', 'update', 'delete'];

  // Fetch initial data
  const fetchPermissions = useCallback(async () => {
    try {
      const data = await getPermissions();
      setPermissions(data);
    } catch (err) {
      console.error('Error fetching permissions:', err);
      setError(tRef.current('permissions.errors.fetchPermissions', { defaultValue: 'Failed to fetch permissions' }));
    }
  }, []);

  const fetchRoles = useCallback(async () => {
    try {
      // Inspectable roles: a capability-owned role is listed, read-only, where its capability is served.
      const data = await getInspectableRoles();
      setRoles(data);
    } catch (err) {
      console.error('Error fetching roles:', err);
      setError(tRef.current('permissions.errors.fetchRoles', { defaultValue: 'Failed to fetch roles' }));
    }
  }, []);

  const fetchRolePermissions = useCallback(async (roleId: string) => {
    try {
      const data = await getRolePermissions(roleId);
      setRolePermissions(data.map((p: IPermission) => p.permission_id));
    } catch (err) {
      console.error('Error fetching role permissions:', err);
      setError(tRef.current('permissions.errors.fetchRolePermissions', { defaultValue: 'Failed to fetch role permissions' }));
    }
  }, []);

  useEffect(() => {
    fetchPermissions();
    fetchRoles();
  }, [fetchPermissions, fetchRoles]);

  // Filter permissions by view mode
  const filteredPermissions = useMemo(() => {
    return permissions.filter(p => viewMode === 'msp' ? p.msp : p.client);
  }, [permissions, viewMode]);

  // Filter roles by view mode and sort alphabetically
  const filteredRoles = useMemo(() => {
    return roles
      .filter(r => viewMode === 'msp' ? r.msp : r.client)
      .sort((a, b) => a.role_name.localeCompare(b.role_name));
  }, [roles, viewMode]);

  const list = useListController({
    id: 'permissions',
    filters: [
      selectFilter({
        key: 'role',
        name: t('permissions.columns.role', { defaultValue: 'Role' }),
        options: [
          { value: 'all', label: t('permissions.filters.allRoles', { defaultValue: 'All roles' }) },
          ...filteredRoles.map(role => ({
            value: role.role_id,
            label: isManagedRole(role) ? `${role.role_name} · ${t('managedRole.badge')}` : role.role_name
          })),
        ],
        all: 'all',
        optionsLoadLater: true,
      }),
      selectFilter({
        key: 'resource',
        name: t('permissions.columns.resource', { defaultValue: 'Resource' }),
        options: [
          { value: 'all', label: t('permissions.filters.allResources', { defaultValue: 'All resources' }) },
          ...Array.from(new Set(filteredPermissions.map(p => p.resource))).sort()
            .map(resource => ({ value: resource, label: resourceLabel(resource) })),
        ],
        all: 'all',
        optionsLoadLater: true,
      }),
    ],
    address: { prefix: 'perms.' },
  });
  const { resource: selectedResource, role } = list.query.values;
  // The address may name a role that is gone, not loaded yet or of the other view. The matrix must
  // never edit a role that the role control does not name.
  const selectedRole = filteredRoles.some(r => r.role_id === role) ? role : 'all';

  const showView = (view: ViewMode) => {
    setViewMode(view);
    if (!roles.some(r => r.role_id === role && r[view])) list.setFilter('role', 'all');
  };

  useEffect(() => {
    if (selectedRole && selectedRole !== 'all') {
      fetchRolePermissions(selectedRole);
    }
  }, [selectedRole, fetchRolePermissions]);

  const roleIsManaged = useCallback(
    (roleId: string) => roles.some(r => r.role_id === roleId && isManagedRole(r)),
    [roles],
  );
  const selectedRoleIsManaged = selectedRole !== 'all' && roleIsManaged(selectedRole);
  const selectedManagedRole = selectedRoleIsManaged ? roles.find(r => r.role_id === selectedRole) : undefined;

  const hasUnsavedChanges = useMemo(() => {
    return pendingChanges.size > 0;
  }, [pendingChanges]);

  const hasAdminRoleChanges = useMemo(() => {
    return Array.from(pendingChanges).some(([roleId, changes]) => {
      const role = roles.find(r => r.role_id === roleId);
      return !!role && Array.from(changes.keys()).some(permissionId =>
        isPermissionEditLocked(role, permissions.find(p => p.permission_id === permissionId)),
      );
    });
  }, [pendingChanges, roles, permissions]);

  // Fetch all role permissions
  const fetchAllRolePermissions = useCallback(async () => {
    try {
      const rolePermissionsMap = new Map<string, string[]>();
      
      // For each role, get their permissions
      for (const role of filteredRoles) {
        const rolePerms = await getRolePermissions(role.role_id);
        const permIds = rolePerms.map((p: IPermission) => p.permission_id);
        rolePermissionsMap.set(role.role_id, permIds);
      }
      
      setAllRolePermissions(rolePermissionsMap);
      setOriginalRolePermissions(new Map(rolePermissionsMap));
    } catch (err) {
      console.error('Error fetching all role permissions:', err);
      setError(tRef.current('permissions.errors.fetchRolePermissions', { defaultValue: 'Failed to fetch role permissions' }));
    }
  }, [filteredRoles]);

  useEffect(() => {
    if (filteredRoles.length > 0) {
      fetchAllRolePermissions();
    }
  }, [filteredRoles, fetchAllRolePermissions]);

  // Create permission rows (one per resource)
  const permissionRows = useMemo((): PermissionRow[] => {
    const rows = new Map<string, PermissionRow>();
    
    filteredPermissions.forEach(permission => {
      if (!rows.has(permission.resource)) {
        rows.set(permission.resource, {
          resource: permission.resource,
          specialActions: []
        });
      }
      
      const row = rows.get(permission.resource)!;
      
      if (standardActions.includes(permission.action)) {
        row[permission.action as 'create' | 'read' | 'update' | 'delete'] = permission;
      } else {
        row.specialActions.push(permission);
      }
    });

    // Sort and filter by selected resource
    return Array.from(rows.values())
      .filter(row => 
        selectedResource === 'all' || 
        row.resource === selectedResource
      )
      .sort((a, b) => a.resource.localeCompare(b.resource));
  }, [filteredPermissions, selectedResource]);

  // Handle permission toggle
  const handlePermissionToggle = (permissionId: string, checked: boolean) => {
    if (!selectedRole || selectedRole === 'all') return;

    // A capability-owned role is read-only here.
    const selectedRoleObj = roles.find(r => r.role_id === selectedRole);
    if (selectedRoleObj && isManagedRole(selectedRoleObj)) {
      toast.error(t('managedRole.permissionsLocked', { role: selectedRoleObj.role_name }));
      return;
    }

    // System Admin grants stay locked; the portal report is an explicit opt-in.
    if (selectedRoleObj && isPermissionEditLocked(selectedRoleObj, permissions.find(p => p.permission_id === permissionId))) {
      toast.error(t('permissions.messages.adminLocked'));
      return;
    }

    // Store the change locally
    setPendingChanges(prev => {
      const newChanges = new Map(prev);
      const roleChanges = newChanges.get(selectedRole) || new Map();
      
      // Get original state
      const originalPermissions = originalRolePermissions.get(selectedRole) || [];
      const isOriginallyChecked = originalPermissions.includes(permissionId);
      
      // If the new state matches the original, remove the pending change
      if (checked === isOriginallyChecked) {
        roleChanges.delete(permissionId);
      } else {
        roleChanges.set(permissionId, checked);
      }
      
      if (roleChanges.size === 0) {
        newChanges.delete(selectedRole);
      } else {
        newChanges.set(selectedRole, roleChanges);
      }
      
      return newChanges;
    });
    
    // Update the UI immediately
    if (checked) {
      setRolePermissions(prev => [...prev, permissionId]);
    } else {
      setRolePermissions(prev => prev.filter(id => id !== permissionId));
    }
  };

  // Handle permission toggle for a specific role (resource view)
  const handlePermissionToggleForRole = (permissionId: string, roleId: string, checked: boolean) => {
    // A capability-owned role is read-only here.
    const roleObj = roles.find(r => r.role_id === roleId);
    if (roleObj && isManagedRole(roleObj)) {
      toast.error(t('managedRole.permissionsLocked', { role: roleObj.role_name }));
      return;
    }

    // System Admin grants stay locked; the portal report is an explicit opt-in.
    if (roleObj && isPermissionEditLocked(roleObj, permissions.find(p => p.permission_id === permissionId))) {
      toast.error(t('permissions.messages.adminLocked'));
      return;
    }

    // Store the change locally
    setPendingChanges(prev => {
      const newChanges = new Map(prev);
      const roleChanges = newChanges.get(roleId) || new Map();
      
      // Get original state
      const originalPermissions = originalRolePermissions.get(roleId) || [];
      const isOriginallyChecked = originalPermissions.includes(permissionId);
      
      // If the new state matches the original, remove the pending change
      if (checked === isOriginallyChecked) {
        roleChanges.delete(permissionId);
      } else {
        roleChanges.set(permissionId, checked);
      }
      
      if (roleChanges.size === 0) {
        newChanges.delete(roleId);
      } else {
        newChanges.set(roleId, roleChanges);
      }
      
      return newChanges;
    });
    
    // Update the UI immediately
    setAllRolePermissions(prev => {
      const newMap = new Map(prev);
      const rolePerms = newMap.get(roleId) || [];
      if (checked && !rolePerms.includes(permissionId)) {
        newMap.set(roleId, [...rolePerms, permissionId]);
      } else if (!checked) {
        newMap.set(roleId, rolePerms.filter(id => id !== permissionId));
      }
      return newMap;
    });
    
    // Update current role permissions if it's the selected role
    if (roleId === selectedRole) {
      if (checked) {
        setRolePermissions(prev => [...prev, permissionId]);
      } else {
        setRolePermissions(prev => prev.filter(id => id !== permissionId));
      }
    }
  };

  // Toggle row expansion for special actions
  const toggleRow = (resource: string) => {
    setExpandedRows(prev => {
      const next = new Set(prev);
      if (next.has(resource)) {
        next.delete(resource);
      } else {
        next.add(resource);
      }
      return next;
    });
  };

  // Handle save changes
  const handleSaveChanges = async () => {
    // Locked Admin grants cannot reach this save path; the report opt-in can.
    setShowConfirmDialog(true);
  };

  // Perform the actual save
  const performSave = async () => {
    setIsSaving(true);
    setError(null);
    
    try {
      const promises: Promise<unknown>[] = [];
      
      // Process all pending changes
      pendingChanges.forEach((roleChanges, roleId) => {
        roleChanges.forEach((shouldAdd, permissionId) => {
          if (shouldAdd) {
            promises.push(assignPermissionToRole(roleId, permissionId));
          } else {
            promises.push(removePermissionFromRole(roleId, permissionId));
          }
        });
      });
      
      const results = await Promise.all(promises);
      const firstError = results.find(isReturnedActionError);
      if (firstError) {
        throw firstError;
      }
      
      // Clear pending changes
      setPendingChanges(new Map());
      
      // Refresh data
      await fetchAllRolePermissions();
      if (selectedRole && selectedRole !== 'all') {
        await fetchRolePermissions(selectedRole);
      }
      
      toast.success(t('permissions.messages.permissionsUpdated'));
    } catch (err) {
      setError(t('permissions.errors.savePermissions', { defaultValue: 'Failed to save permissions' }));
      handleError(err, t('permissions.errors.savePermissions', { defaultValue: 'Failed to save permissions' }));
    } finally {
      setIsSaving(false);
      setShowConfirmDialog(false);
    }
  };

  // Handle cancel changes
  const handleCancelChanges = async () => {
    setPendingChanges(new Map());
    
    // Refresh data to restore original state
    await fetchAllRolePermissions();
    if (selectedRole && selectedRole !== 'all') {
      await fetchRolePermissions(selectedRole);
    }
  };

  // Calculate statistics
  const stats = useMemo(() => {
    const totalPermissions = filteredPermissions.length;
    const assignedPermissions = filteredPermissions.filter(p => 
      rolePermissions.includes(p.permission_id)
    ).length;
    return { total: totalPermissions, assigned: assignedPermissions };
  }, [filteredPermissions, rolePermissions]);

  // Determine what type of view to show based on selections
  const viewType = useMemo(() => {
    if (selectedRole !== 'all' && selectedResource === 'all') return 'role-all-resources';
    if (selectedRole !== 'all' && selectedResource !== 'all') return 'role-specific-resource';
    if (selectedRole === 'all' && selectedResource !== 'all') return 'all-roles-specific-resource';
    return 'empty';
  }, [selectedRole, selectedResource]);

  // Prepare table data based on view type
  const tableData = useMemo((): PermissionRow[] | RolePermissionRow[] => {
    switch (viewType) {
      case 'role-all-resources':
        // Show all resources for selected role (current behavior)
        return permissionRows;
      
      case 'role-specific-resource':
        // Show specific resource for selected role
        return permissionRows.filter(row => row.resource === selectedResource);
      
      case 'all-roles-specific-resource':
        // Show all roles for specific resource
        const resourcePermissions = filteredPermissions.filter(p => 
          p.resource === selectedResource
        );
        
        // Group permissions by action for easy lookup
        const permissionsByAction = new Map<string, IPermission>();
        const specialActions: IPermission[] = [];
        
        resourcePermissions.forEach(p => {
          if (standardActions.includes(p.action)) {
            permissionsByAction.set(p.action, p);
          } else {
            specialActions.push(p);
          }
        });
        
        // Create a row for each role showing their permissions for this resource
        return filteredRoles.map(role => {
          const rolePerms = allRolePermissions.get(role.role_id) || [];
          
          return {
            role_id: role.role_id,
            role_name: role.role_name,
            create: permissionsByAction.get('create'),
            read: permissionsByAction.get('read'),
            update: permissionsByAction.get('update'),
            delete: permissionsByAction.get('delete'),
            specialActions: specialActions,
            rolePermissions: rolePerms
          };
        });
        
      default:
        return [];
    }
  }, [viewType, permissionRows, selectedResource, filteredPermissions, filteredRoles, allRolePermissions, standardActions]);

  // Helper function to render permission checkbox with optional tooltip
  const renderPermissionCheckbox = (permission: IPermission | undefined) => {
    if (!permission) {
      return <span className="text-gray-400">-</span>;
    }

    // Check if there's a pending change for this permission
    const pendingChange = selectedRole !== 'all' && pendingChanges.get(selectedRole)?.get(permission.permission_id);
    const isChecked = pendingChange !== undefined 
      ? pendingChange 
      : rolePermissions.includes(permission.permission_id);
    
    const checkbox = (
      <Checkbox
        checked={isChecked}
        onChange={(e) => handlePermissionToggle(permission.permission_id, e.target.checked)}
        disabled={!selectedRole || selectedRole === 'all' || selectedRoleIsManaged}
        className={pendingChange !== undefined ? 'ring-2 ring-[rgb(var(--color-primary-500))]' : ''}
      />
    );

    if (permission.description) {
      return (
        <Tooltip content={permissionDescription(permission)}>
          <div className="inline-block">
            {checkbox}
          </div>
        </Tooltip>
      );
    }

    return checkbox;
  };

  // Helper function to render permission checkbox for any role/permission combination
  const renderPermissionCheckboxForRole = (permission: IPermission | undefined, roleId: string, rolePermissions: string[]) => {
    if (!permission) {
      return <span className="text-gray-400">-</span>;
    }

    // Check if there's a pending change for this permission
    const pendingChange = pendingChanges.get(roleId)?.get(permission.permission_id);
    const isChecked = pendingChange !== undefined 
      ? pendingChange 
      : rolePermissions.includes(permission.permission_id);

    const checkbox = (
      <Checkbox
        checked={isChecked}
        onChange={(e) => handlePermissionToggleForRole(permission.permission_id, roleId, e.target.checked)}
        disabled={roleIsManaged(roleId)}
        className={pendingChange !== undefined ? 'ring-2 ring-[rgb(var(--color-primary-500))]' : ''}
      />
    );

    if (permission.description) {
      return (
        <Tooltip content={permissionDescription(permission)}>
          <div className="inline-block">
            {checkbox}
          </div>
        </Tooltip>
      );
    }

    return checkbox;
  };

  // Define columns for role-based view
  const roleColumns: ColumnDefinition<PermissionRow>[] = [
    {
      title: t('permissions.columns.resource', { defaultValue: 'Resource' }),
      dataIndex: 'resource',
      width: '30%',
      minWidth: '150px',
      render: (value: string) => (
        <span className="font-medium capitalize">
          {resourceLabel(value)}
        </span>
      )
    },
    {
      title: t('permissions.columns.create', { defaultValue: 'Create' }),
      dataIndex: 'create',
      keep: 2,
      width: '10%',
      minWidth: '84px',
      render: (value: IPermission | undefined) => (
        <div>
          {renderPermissionCheckbox(value)}
        </div>
      )
    },
    {
      title: t('permissions.columns.read', { defaultValue: 'Read' }),
      dataIndex: 'read',
      keep: 1,
      width: '10%',
      minWidth: '84px',
      render: (value: IPermission | undefined) => (
        <div>
          {renderPermissionCheckbox(value)}
        </div>
      )
    },
    {
      title: t('permissions.columns.update', { defaultValue: 'Update' }),
      dataIndex: 'update',
      keep: 3,
      width: '10%',
      minWidth: '84px',
      render: (value: IPermission | undefined) => (
        <div>
          {renderPermissionCheckbox(value)}
        </div>
      )
    },
    {
      title: t('permissions.columns.delete', { defaultValue: 'Delete' }),
      dataIndex: 'delete',
      keep: 4,
      width: '10%',
      minWidth: '84px',
      render: (value: IPermission | undefined) => (
        <div>
          {renderPermissionCheckbox(value)}
        </div>
      )
    },
    {
      title: t('permissions.columns.specialActions', { defaultValue: 'Special actions' }),
      dataIndex: 'specialActions',
      keep: 5,
      width: '30%',
      minWidth: '160px',
      render: (value: IPermission[], record: PermissionRow) => {
        if (value.length === 0) {
          return <span className="text-sm text-gray-400">{t('permissions.none', { defaultValue: 'None' })}</span>;
        }

        const isExpanded = expandedRows.has(record.resource);
        
        return (
          <div>
            <button
              onClick={() => toggleRow(record.resource)}
              className="text-sm text-blue-600 hover:text-blue-700 flex items-center gap-1"
            >
              {isExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              {t('permissions.actionCount', { defaultValue: '{{count}} actions', count: value.length })}
            </button>
            {isExpanded && (
              <div className="mt-2 space-y-1">
                {value.map(permission => (
                  <label
                    key={permission.permission_id}
                    className="flex items-center gap-2 text-sm"
                  >
                    {renderPermissionCheckbox(permission)}
                    <span className="capitalize">
                      {permission.action.replace(/_/g, ' ')}
                    </span>
                  </label>
                ))}
              </div>
            )}
          </div>
        );
      }
    }
  ];

  // Define columns for resource-based view
  const resourceColumns: ColumnDefinition<RolePermissionRow>[] = [
    {
      title: t('permissions.columns.role', { defaultValue: 'Role' }),
      dataIndex: 'role_name',
      width: '30%',
      minWidth: '150px',
      render: (value: string) => (
        <span className="font-medium">
          {value}
        </span>
      )
    },
    {
      title: t('permissions.columns.create', { defaultValue: 'Create' }),
      dataIndex: 'create',
      keep: 2,
      width: '10%',
      minWidth: '84px',
      render: (value: IPermission | undefined, record: RolePermissionRow) => (
        <div>
          {renderPermissionCheckboxForRole(value, record.role_id, record.rolePermissions)}
        </div>
      )
    },
    {
      title: t('permissions.columns.read', { defaultValue: 'Read' }),
      dataIndex: 'read',
      keep: 1,
      width: '10%',
      minWidth: '84px',
      render: (value: IPermission | undefined, record: RolePermissionRow) => (
        <div>
          {renderPermissionCheckboxForRole(value, record.role_id, record.rolePermissions)}
        </div>
      )
    },
    {
      title: t('permissions.columns.update', { defaultValue: 'Update' }),
      dataIndex: 'update',
      keep: 3,
      width: '10%',
      minWidth: '84px',
      render: (value: IPermission | undefined, record: RolePermissionRow) => (
        <div>
          {renderPermissionCheckboxForRole(value, record.role_id, record.rolePermissions)}
        </div>
      )
    },
    {
      title: t('permissions.columns.delete', { defaultValue: 'Delete' }),
      dataIndex: 'delete',
      keep: 4,
      width: '10%',
      minWidth: '84px',
      render: (value: IPermission | undefined, record: RolePermissionRow) => (
        <div>
          {renderPermissionCheckboxForRole(value, record.role_id, record.rolePermissions)}
        </div>
      )
    },
    {
      title: t('permissions.columns.specialActions', { defaultValue: 'Special actions' }),
      dataIndex: 'specialActions',
      keep: 5,
      width: '30%',
      minWidth: '160px',
      render: (value: IPermission[], record: RolePermissionRow) => {
        if (value.length === 0) {
          return <span className="text-sm text-gray-400">{t('permissions.none', { defaultValue: 'None' })}</span>;
        }
        
        const isExpanded = expandedRows.has(record.role_id);
        
        return (
          <div>
            <button
              onClick={() => toggleRow(record.role_id)}
              className="text-sm text-blue-600 hover:text-blue-700 flex items-center gap-1"
            >
              {isExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              {t('permissions.actionCount', { defaultValue: '{{count}} actions', count: value.length })}
            </button>
            {isExpanded && (
              <div className="mt-2 space-y-1">
                {value.map(permission => (
                  <label
                    key={permission.permission_id}
                    className="flex items-center gap-2 text-sm"
                  >
                    {renderPermissionCheckboxForRole(permission, record.role_id, record.rolePermissions)}
                    <span className="capitalize">
                      {permission.action.replace(/_/g, ' ')}
                    </span>
                  </label>
                ))}
              </div>
            )}
          </div>
        );
      }
    }
  ];

  return (
    <SettingsSection
      wide
      title={t('permissions.title', { defaultValue: 'Manage permissions' })}
      description={t('permissions.description', { defaultValue: 'Configure access permissions for different roles and resources' })}
      actions={(
        <ViewSwitcher
          currentView={viewMode}
          onChange={showView}
          options={buildViewOptions(t)}
        />
      )}
    >
      <ListFilterToolbar controller={list} />

      {/* A capability-owned role is inspected here, never edited. */}
      {selectedManagedRole && <ManagedRoleNotice role={selectedManagedRole} roleName={selectedManagedRole.role_name} />}

      {/* Stats */}
      <div className="text-sm text-muted-foreground">
        {viewType === 'empty' ? t('permissions.stats.empty', { defaultValue: 'Select a role or resource to view permissions' }) :
         viewType === 'all-roles-specific-resource' ? t('permissions.stats.rolesForResource', { defaultValue: '{{count}} roles for {{resource}}', count: tableData.length, resource: resourceLabel(selectedResource) }) :
         t('permissions.stats.resourcesAndPermissions', { defaultValue: '{{count}} resources • {{assigned}}/{{total}} permissions', count: tableData.length, assigned: stats.assigned, total: stats.total })}
      </div>

      {/* Error Message */}
      {error && (
        <div className="bg-destructive/10 text-destructive p-3 rounded-md text-sm">
          {error}
        </div>
      )}

      {/* Permissions Table */}
      {viewType === 'empty' ? (
        <div className="text-sm text-muted-foreground">
          {t('permissions.selectPrompt', { defaultValue: 'Please select a role or resource to manage permissions' })}
        </div>
      ) : viewType === 'all-roles-specific-resource' ? (
        <DataTable
          id="permissions-matrix-table"
          data={tableData as RolePermissionRow[]}
          columns={resourceColumns}
          pagination={false}
          pageSize={999}
        />
      ) : (
        <DataTable
          id="permissions-matrix-table"
          data={tableData as PermissionRow[]}
          columns={roleColumns}
          pagination={false}
          pageSize={999}
        />
      )}

      {/* Save/Cancel Buttons */}
      {hasUnsavedChanges && (
        <SettingsRow className="items-center">
          <Button
            id="cancel-changes-button"
            variant="ghost"
            onClick={handleCancelChanges}
            disabled={isSaving}
          >
            {t('permissions.actions.cancel', { defaultValue: 'Cancel' })}
          </Button>
          {hasAdminRoleChanges ? (
            <Tooltip content={t('permissions.adminLockedTooltip', { defaultValue: 'Admin role permissions are system-defined and cannot be changed' })}>
              <span>
                <Button
                  id="save-changes-button"
                  disabled={true}
                  className="flex items-center gap-2"
                >
                  {t('common:actions.saveChanges')}
                </Button>
              </span>
            </Tooltip>
          ) : (
            <Button
              id="save-changes-button"
              onClick={handleSaveChanges}
              disabled={isSaving}
              className="flex items-center gap-2"
            >
              {isSaving ? (
                <>
                  <div className="h-4 w-4 animate-spin rounded-full border-2 border-current border-t-transparent" />
                  {t('common:actions.saving')}
                </>
              ) : (
                <>
                  {t('common:actions.saveChanges')}
                </>
              )}
            </Button>
          )}
          <div className="text-sm text-muted-foreground">
            {hasAdminRoleChanges
              ? t('permissions.messages.adminLocked', { defaultValue: 'Admin role permissions cannot be modified' })
              : t('permissions.unsavedChanges', { defaultValue: 'You have unsaved changes' })}
          </div>
        </SettingsRow>
      )}
      
      {/* Confirmation Dialog */}
      <ConfirmationDialog
        isOpen={showConfirmDialog}
        onClose={() => setShowConfirmDialog(false)}
        title={t('permissions.confirm.title', { defaultValue: 'Confirm permission changes' })}
        message={t('permissions.confirm.message', { defaultValue: 'Are you sure you want to save these permission changes?' })}
        onConfirm={performSave}
        confirmLabel={t('common:actions.saveChanges')}
        cancelLabel={t('permissions.actions.cancel', { defaultValue: 'Cancel' })}
        isConfirming={isSaving}
      />
    </SettingsSection>
  );
}
