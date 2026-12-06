'use client';

import React, { useState, useEffect } from 'react';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import type { IPermission, IUserWithRoles } from '@alga-psa/types';
import { IUser, IRole } from '@shared/interfaces/user.interfaces';
import { getCurrentUser, getUserRolesWithPermissions } from '@alga-psa/user-composition/actions/userQueryActions';
import type { ClientUserWithLocations } from '../../actions/client-portal-actions/clientUserActions';
import {
  getClientUserById,
  updateClientUser, 
  getClientUserManagerOptions,
  resetClientUserPassword,
  getClientPortalRoles,
  getClientUserRoles,
  assignClientUserRole,
  removeClientUserRole
} from '../../actions/client-portal-actions/clientUserActions';
import { useDrawer } from "@alga-psa/ui";
import { Input } from '@alga-psa/ui/components/Input';
import { Button } from '@alga-psa/ui/components/Button';
import { Switch } from '@alga-psa/ui/components/Switch';
import { Card, CardContent } from '@alga-psa/ui/components/Card';
import { Tooltip } from '@alga-psa/ui/components/Tooltip';
import { DrawerFooter } from '@alga-psa/ui/components/Drawer';
import { Eye, EyeOff, ChevronDown, ChevronUp, X } from 'lucide-react';
import ClientPasswordChangeForm from './ClientPasswordChangeForm';
import CustomSelect, { SelectOption } from '@alga-psa/ui/components/CustomSelect';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';

interface ClientUserDetailsProps {
  userId: string;
  onUpdate: () => void;
}

const NO_MANAGER = '__none__';

const isReturnedActionError = (value: unknown) =>
  isActionMessageError(value) || isActionPermissionError(value);

const ClientUserDetails: React.FC<ClientUserDetailsProps> = ({ userId, onUpdate }) => {
  const { t: tProfile } = useTranslation('client-portal');
  const { t: tCommon } = useTranslation('common');
  const [user, setUser] = useState<ClientUserWithLocations | null>(null);
  const [currentUser, setCurrentUser] = useState<IUserWithRoles | null>(null);
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [email, setEmail] = useState('');
  const [isActive, setIsActive] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const { closeDrawer } = useDrawer();

  // Password reset states
  const [canResetPassword, setCanResetPassword] = useState(false);
  const [adminNewPassword, setAdminNewPassword] = useState('');
  const [showAdminNewPassword, setShowAdminNewPassword] = useState(false);
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [passwordSuccess, setPasswordSuccess] = useState<string | null>(null);
  const [isOwnProfile, setIsOwnProfile] = useState(false);
  const [isAdminPasswordExpanded, setIsAdminPasswordExpanded] = useState(false);
  
  // Reports-to (manager) state. Options are same-client contacts, excluding self and own reports.
  const [managerOptions, setManagerOptions] = useState<Array<{ contact_name_id: string; full_name: string }>>([]);
  const [managerContactId, setManagerContactId] = useState<string>(NO_MANAGER);
  const [initialManagerContactId, setInitialManagerContactId] = useState<string>(NO_MANAGER);
  const [managerEditable, setManagerEditable] = useState(false);

  // Role management states
  const [userRoles, setUserRoles] = useState<IRole[]>([]);
  const [availableRoles, setAvailableRoles] = useState<IRole[]>([]);
  const [selectedRoleId, setSelectedRoleId] = useState<string>('');
  const [canManageRoles, setCanManageRoles] = useState(false);

  useEffect(() => {
    fetchUserDetails();
    fetchCurrentUser();
  }, [userId]);

  const fetchCurrentUser = async () => {
    try {
      const user = await getCurrentUser();
      setCurrentUser(user);
      if (user) {
        // Check if user has permission to reset passwords
        const rolesWithPermissions = await getUserRolesWithPermissions(user.user_id);
        
        const hasPasswordResetPermission = rolesWithPermissions.some(role => 
          role.permissions.some((permission: IPermission) => 
            `${permission.resource}.${permission.action}` === 'user.reset_password'
          )
        );
        
        const hasRoleManagementPermission = rolesWithPermissions.some(role => 
          role.permissions.some((permission: IPermission) => 
            `${permission.resource}.${permission.action}` === 'user.update' ||
            `${permission.resource}.${permission.action}` === 'role.assign'
          )
        );
        
        setCanResetPassword(hasPasswordResetPermission);
        setCanManageRoles(hasRoleManagementPermission);
        setIsOwnProfile(user.user_id === userId);
        
        console.log('Current user roles:', user.roles?.map(r => r.role_name));
        console.log('Has password reset permission:', hasPasswordResetPermission);
        console.log('Has role management permission:', hasRoleManagementPermission);
        console.log('Is own profile:', user.user_id === userId);
      }
    } catch (err) {
      console.error('Error fetching current user:', err);
    }
  };

  const fetchUserDetails = async () => {
    try {
      setLoading(true);
      setError(null);
      const fetchedUser = await getClientUserById(userId);
      if (fetchedUser) {
        setUser(fetchedUser);
        setFirstName(fetchedUser.first_name || '');
        setLastName(fetchedUser.last_name || '');
        setEmail(fetchedUser.email);
        setIsActive(!fetchedUser.is_inactive);
        
        // Reports-to options (only present when the user is linked to a contact)
        const managerData = await getClientUserManagerOptions(userId);
        if (managerData && !isReturnedActionError(managerData) && 'options' in managerData) {
          setManagerOptions(managerData.options);
          const current = managerData.managerContactId ?? NO_MANAGER;
          setManagerContactId(current);
          setInitialManagerContactId(current);
          setManagerEditable(managerData.options.length > 0 || managerData.managerContactId !== null);
        } else {
          setManagerEditable(false);
        }

        // Fetch user's current roles
        const roles = await getClientUserRoles(userId);
        setUserRoles(roles);
        
        // Fetch available roles for assignment
        const allRoles = await getClientPortalRoles();
        setAvailableRoles(allRoles);
      } else {
        setError(tProfile('clientSettings.users.userNotFound', 'User not found'));
      }
    } catch (err) {
      console.error('Error fetching user details:', err);
      setError(tProfile('clientSettings.users.failedToLoad', 'Failed to load user details. Please try again.'));
    } finally {
      setLoading(false);
    }
  };

  const handleSave = async () => {
    if (user) {
      try {
        const updatedUserData: Partial<IUser> & { manager_contact_id?: string | null } = {
          first_name: firstName,
          last_name: lastName,
          email: email,
          is_inactive: !isActive,
        };
        // Only send the manager when it changed, so unrelated edits never rewrite it.
        if (managerEditable && managerContactId !== initialManagerContactId) {
          updatedUserData.manager_contact_id = managerContactId === NO_MANAGER ? null : managerContactId;
        }
        
        const updatedUser = await updateClientUser(user.user_id, updatedUserData);
        if (isReturnedActionError(updatedUser)) {
          setError(getErrorMessage(updatedUser));
          return;
        }

        if (updatedUser) {
          setUser((prev) => (prev ? { ...prev, ...updatedUser } : prev));
          onUpdate();
          closeDrawer();
        } else {
          setError(tProfile('clientSettings.users.failedToUpdate', 'Failed to update user. User not found.'));
        }
      } catch (err) {
        console.error('Error updating user:', err);
        setError(tProfile('clientSettings.users.failedToUpdate', 'Failed to update user. Please try again.'));
      }
    }
  };

  const handleAssignRole = async () => {
    if (!selectedRoleId) return;
    
    try {
      const result = await assignClientUserRole(userId, selectedRoleId);
      if (isReturnedActionError(result)) {
        setError(getErrorMessage(result));
        return;
      }
      // Refresh user roles
      const updatedRoles = await getClientUserRoles(userId);
      setUserRoles(updatedRoles);
      setSelectedRoleId('');
    } catch (err) {
      console.error('Error assigning role:', err);
      setError(tProfile('clientSettings.users.failedToAssignRole', 'Failed to assign role'));
    }
  };
  
  const handleRemoveRole = async (roleId: string) => {
    try {
      const result = await removeClientUserRole(userId, roleId);
      if (isReturnedActionError(result)) {
        setError(getErrorMessage(result));
        return;
      }
      // Refresh user roles
      const updatedRoles = await getClientUserRoles(userId);
      setUserRoles(updatedRoles);
    } catch (err) {
      console.error('Error removing role:', err);
      setError(tProfile('clientSettings.users.failedToRemoveRole', 'Failed to remove role'));
    }
  };

  const handleAdminResetPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setPasswordError(null);
    setPasswordSuccess(null);

    if (adminNewPassword.length < 8) {
      setPasswordError(tProfile('profile.changePassword.requirements'));
      return;
    }

    try {
      const result = await resetClientUserPassword(userId, adminNewPassword);
      if (result.success) {
        setPasswordSuccess(tProfile('profile.changePassword.success'));
        setAdminNewPassword('');
        // Collapse the form after successful password change
        setTimeout(() => {
          setIsAdminPasswordExpanded(false);
          setPasswordSuccess(null);
        }, 2000);
      } else {
        setPasswordError(result.error || tProfile('profile.changePassword.error'));
      }
    } catch (err) {
      setPasswordError(tProfile('profile.changePassword.error'));
    }
  };

  if (loading) {
    return (
      <Card className="p-6">
        <CardContent>
          <div className="text-sm">{tCommon('common.loading')}</div>
        </CardContent>
      </Card>
    );
  }

  if (error) {
    return (
      <Card className="p-6">
        <CardContent>
          <div className="text-sm text-red-500">{tCommon('common.error')}: {error}</div>
        </CardContent>
      </Card>
    );
  }

  if (!user) {
    return (
      <Card className="p-6">
        <CardContent>
          <div className="text-sm">{tProfile('clientSettings.users.userNotFound', 'No user found')}</div>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card className="space-y-6 p-6">
      <h2 className="text-xl font-bold mb-6">{tProfile('clientSettings.users.editUser')}</h2>
      
      <div className="flex flex-col gap-4">
        <div>
          <label className="text-sm font-medium mb-2 block">
            {tProfile('clientSettings.users.firstName')}
          </label>
          <Input
            id={`user-${userId}-first-name`}
            type="text"
            value={firstName}
            onChange={(e) => setFirstName(e.target.value)}
            placeholder={tProfile('clientSettings.users.firstName')}
            className="w-full"
          />
        </div>

        <div>
          <label className="text-sm font-medium mb-2 block">
            {tProfile('clientSettings.users.lastName')}
          </label>
          <Input
            id={`user-${userId}-last-name`}
            type="text"
            value={lastName}
            onChange={(e) => setLastName(e.target.value)}
            placeholder={tProfile('clientSettings.users.lastName')}
            className="w-full"
          />
        </div>

        <div>
          <label className="text-sm font-medium mb-2 block">
            {tProfile('clientSettings.users.email')}
          </label>
          <Input
            id={`user-${userId}-email`}
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder={tProfile('clientSettings.users.email')}
            className="w-full"
          />
        </div>

        {(user?.locations?.length || user?.work_arrangement) ? (
          <div>
            <label className="text-sm font-medium mb-2 block">
              {tProfile('clientSettings.users.locations', { defaultValue: 'Locations' })}
            </label>
            {/* Read-only: locations are managed by the service provider, and the portal write path
                rejects them outright rather than dropping them quietly. */}
            <div id={`user-${userId}-locations`} className="text-sm text-gray-700 space-y-0.5">
              {user?.work_arrangement === 'remote' && (user?.locations?.length ?? 0) === 0 ? (
                <div>{tProfile('clientSettings.users.remote', { defaultValue: 'Remote' })}</div>
              ) : (
                (user?.locations ?? []).map((location) => (
                  <div key={location.location_id}>
                    {location.location_name || '—'}
                    {location.is_primary
                      ? ` • ${tProfile('clientSettings.users.primaryLocation', { defaultValue: 'Primary' })}`
                      : ''}
                  </div>
                ))
              )}
              {user?.work_arrangement === 'remote' && (user?.locations?.length ?? 0) > 0 ? (
                <div className="text-gray-500">
                  {tProfile('clientSettings.users.remote', { defaultValue: 'Remote' })}
                </div>
              ) : null}
            </div>
          </div>
        ) : null}

        <div className="flex items-center justify-between py-3">
          <div className="flex-1">
            <div className="text-sm font-medium">{tProfile('clientSettings.users.status')}</div>
            <div className="text-sm text-gray-500 block">{tProfile('clientSettings.users.statusDescription', 'Set user account status')}</div>
          </div>
          <div className="flex items-center gap-3">
            <div className="text-sm text-gray-500">
              {isActive ? tProfile('clientSettings.users.active') : tProfile('clientSettings.users.inactive')}
            </div>
            <Switch
              checked={isActive}
              onCheckedChange={(checked) => setIsActive(checked)}
              className="data-[state=checked]:bg-success"
            />
          </div>
        </div>

        {managerEditable && (
          <div>
            <label className="text-sm font-medium mb-2 block">
              {tProfile('clientSettings.users.reportsTo', 'Reports to')}
            </label>
            <CustomSelect
              id={`user-${userId}-reports-to`}
              value={managerContactId}
              onValueChange={setManagerContactId}
              options={[
                { value: NO_MANAGER, label: tProfile('clientSettings.users.noManager', 'No manager') },
                ...managerOptions.map((option): SelectOption => ({
                  value: option.contact_name_id,
                  label: option.full_name,
                })),
              ]}
              placeholder={tProfile('clientSettings.users.noManager', 'No manager')}
            />
            <p className="text-sm text-gray-500 mt-1">
              {tProfile(
                'clientSettings.users.reportsToHelp',
                "A manager can see the tickets, devices and projects of the people who report to them, when their visibility group is limited to their own records."
              )}
            </p>
          </div>
        )}

        {/* Role Management Section */}
        {canManageRoles && (
          <div className="mt-4 space-y-4">
            <div>
              <label className="text-sm font-medium mb-2 block">
                {tProfile('clientSettings.users.roles')}
              </label>
              
              {/* Current Roles */}
              <div className="space-y-2 mb-4">
                {userRoles.length > 0 ? (
                  userRoles.map((role) => {
                    // The server refuses to leave a user with no role; don't offer it.
                    const isOnlyRole = userRoles.length === 1;
                    const removeButton = (
                      <Button
                        id={`remove-role-${role.role_id}`}
                        onClick={(e) => {
                          if (isOnlyRole) {
                            e.preventDefault();
                            e.stopPropagation();
                            return;
                          }
                          handleRemoveRole(role.role_id);
                        }}
                        variant="ghost"
                        size="sm"
                        aria-disabled={isOnlyRole || undefined}
                        className={`h-6 w-6 p-0${isOnlyRole ? ' cursor-not-allowed opacity-50' : ''}`}
                      >
                        <X className="h-4 w-4" />
                      </Button>
                    );
                    return (
                      <div key={role.role_id} className="flex items-center justify-between bg-gray-50 p-2 rounded">
                        <span className="text-sm">{role.role_name}</span>
                        {isOnlyRole
                          ? <Tooltip content={tProfile('errors.roles.lastRole')}>{removeButton}</Tooltip>
                          : removeButton}
                      </div>
                    );
                  })
                ) : (
                  <p className="text-sm text-gray-500">{tProfile('clientSettings.users.noRolesAssigned', 'No roles assigned')}</p>
                )}
              </div>
              
              {/* Add Role */}
              <div className="flex gap-2">
                <div className="flex-1">
                  <CustomSelect
                    value={selectedRoleId}
                    onValueChange={setSelectedRoleId}
                    options={availableRoles
                      .filter(role => !userRoles.some(ur => ur.role_id === role.role_id))
                      .map((role): SelectOption => ({
                        value: role.role_id,
                        label: role.role_name
                      }))}
                    placeholder={tProfile('clientSettings.users.selectRole')}
                  />
                </div>
                <Button
                  id="assign-role-btn"
                  onClick={handleAssignRole}
                  disabled={!selectedRoleId}
                  size="sm"
                >
                  {tProfile('clientSettings.users.assignRole', 'Assign Role')}
                </Button>
              </div>
            </div>
          </div>
        )}

        {/* Password Change Section */}
        {isOwnProfile && (
          <ClientPasswordChangeForm className="mt-4" />
        )}
        
        {/* Admin Password Reset Section - shown for users with permission when viewing other users */}
        {canResetPassword && !isOwnProfile && (
          <Card className="mt-4">
            <div className="p-4">
              <button
                type="button"
                onClick={() => setIsAdminPasswordExpanded(!isAdminPasswordExpanded)}
                className="w-full flex items-center justify-between text-left hover:bg-gray-50 p-2 rounded-md transition-colors"
              >
                <span className="text-base font-medium">{tProfile('clientSettings.users.resetPassword', 'Reset User Password')}</span>
                {isAdminPasswordExpanded ? (
                  <ChevronUp className="h-5 w-5 text-gray-500" />
                ) : (
                  <ChevronDown className="h-5 w-5 text-gray-500" />
                )}
              </button>
            </div>
            {isAdminPasswordExpanded && (
              <CardContent className="pt-0">
                <form onSubmit={handleAdminResetPassword} className="space-y-4">
                  <div>
                    <label className="text-sm font-medium mb-2 block">
                      {tProfile('profile.changePassword.new')}
                    </label>
                    <div className="relative">
                      <Input
                        id="admin-new-password"
                        type={showAdminNewPassword ? "text" : "password"}
                        value={adminNewPassword}
                        onChange={(e) => setAdminNewPassword(e.target.value)}
                        className="w-full pr-10"
                        required
                      />
                      <button
                        type="button"
                        onClick={() => setShowAdminNewPassword(!showAdminNewPassword)}
                        className="absolute inset-y-0 right-0 pr-3 flex items-center"
                      >
                        {showAdminNewPassword ? (
                          <Eye className="h-5 w-5 text-gray-400" />
                        ) : (
                          <EyeOff className="h-5 w-5 text-gray-400" />
                        )}
                      </button>
                    </div>
                  </div>
                  <Button id='reset-password-btn' type="submit" variant="default">
                    {tProfile('clientSettings.users.resetPassword', 'Reset Password')}
                  </Button>
                </form>
              </CardContent>
            )}
          </Card>
        )}

        {passwordError && (
          <div className="text-red-500 text-sm mt-2">
            {passwordError}
          </div>
        )}

        {passwordSuccess && (
          <div className="text-green-500 text-sm mt-2">
            {passwordSuccess}
          </div>
        )}
      </div>

      <DrawerFooter>
        <Button
          id="close-button"
          onClick={closeDrawer}
          variant="outline"
        >
          {tCommon('common.cancel')}
        </Button>
        <Button
          id='save-changes-btn'
          onClick={handleSave}
          variant="default"
        >
          {tProfile('clientSettings.messages.saveChanges')}
        </Button>
      </DrawerFooter>
    </Card>
  );
};

export default ClientUserDetails;
