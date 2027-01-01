'use client';

import React, { useState, useEffect } from 'react';
import dynamic from 'next/dynamic';
import { IUser, IUserWithRoles, IRole, isMspPrincipalUserType } from '@alga-psa/types';
import { findUserById, getCurrentUser, getAllUsers, getUserRoles } from '@alga-psa/user-composition/actions/userQueryActions';
import { getUserAvatarUrlsBatchAction } from '@alga-psa/user-composition/actions/avatarActions';
import { updateUser, adminChangeUserPassword } from '@alga-psa/users/actions/user-actions/userActions';
import { getRoles, assignRoleToUser, removeRoleFromUser } from '@alga-psa/users/lib/roleActions';
import { isManagedRole } from '@alga-psa/auth/lib/managedRoles';
import { ManagedRoleBadge, ManagedRoleNotice } from '@alga-psa/auth/components/settings/policy/ManagedRoleNotice';
import {
  getUserCapacity,
  updateUserCapacity,
  getUserWorkSchedule,
  updateUserWorkSchedule,
} from '@alga-psa/scheduling/actions/resourceCapacityActions';
import { parseWeeklyCapacityHours } from '@alga-psa/scheduling/lib/resourceCapacity';
import { parseWorkSchedule, weeklyScheduledHours, type WorkScheduleDay } from '@alga-psa/core/workSchedule';
import { useDrawer } from "@alga-psa/ui";
import { NumericInput } from '@alga-psa/ui/components/NumericInput';
import { Input } from '@alga-psa/ui/components/Input';
import { TimePicker } from '@alga-psa/ui/components/TimePicker';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { FormActions } from '@alga-psa/ui/components/FormActions';
import { Switch } from '@alga-psa/ui/components/Switch';
import { Card } from '@alga-psa/ui/components/Card';
import { Tooltip } from '@alga-psa/ui/components/Tooltip';
import CustomSelect, { SelectOption } from '@alga-psa/ui/components/CustomSelect';
import { Eye, EyeOff, ChevronDown, ChevronUp } from 'lucide-react';
import UserAvatar from '@alga-psa/ui/components/UserAvatar';
import CollapsiblePasswordChangeForm from './CollapsiblePasswordChangeForm';
import { getLicenseUsageAction, getUserSeatAvailabilityAction, type UserSeatAvailability } from '@/lib/actions/licensingActions';
import { LicenseLimitMessage } from './LicenseLimitMessage';
import toast from 'react-hot-toast';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  getErrorMessage,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { DrawerFooter, DrawerHeader } from '@alga-psa/ui/components/Drawer';

interface UserDetailsProps {
  userId: string;
  onUpdate: () => void;
}

// Monday first: a work week reads better than a calendar week here.
const WORK_WEEK_ORDER: WorkScheduleDay['dayOfWeek'][] = [1, 2, 3, 4, 5, 6, 0];

// Weekend days keep a valid window so they satisfy the table's end > start
// CHECK while contributing no capacity.
function defaultWorkSchedule(): WorkScheduleDay[] {
  return WORK_WEEK_ORDER.map((dayOfWeek) => ({
    dayOfWeek,
    isWorking: dayOfWeek >= 1 && dayOfWeek <= 5,
    startTime: '09:00',
    endTime: '17:00',
  })).sort((left, right) => left.dayOfWeek - right.dayOfWeek);
}

// Enterprise (Pro) only: the community stub renders nothing, and the editor gates itself on the tier.
const UserClientPortfolioEditor = dynamic(
  () => import('@enterprise/components/settings/policy/UserClientPortfolioEditor'),
  { ssr: false }
);

const UserDetails: React.FC<UserDetailsProps> = ({ userId, onUpdate }) => {
  const { t } = useTranslation('msp/settings');
  const [user, setUser] = useState<IUserWithRoles | null>(null);
  const [currentUser, setCurrentUser] = useState<IUserWithRoles | null>(null);
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [email, setEmail] = useState('');
  const [isActive, setIsActive] = useState(false);
  const [roles, setRoles] = useState<IRole[]>([]);
  const [availableRoles, setAvailableRoles] = useState<IRole[]>([]);
  const [selectedRole, setSelectedRole] = useState<string>('');
  const [reportsTo, setReportsTo] = useState<string>('');
  const [reportsToOptions, setReportsToOptions] = useState<SelectOption[]>([]);
  const [weeklyCapacity, setWeeklyCapacity] = useState<number | undefined>();
  const [savedCapacity, setSavedCapacity] = useState<number | null>(null);
  const [workSchedule, setWorkSchedule] = useState<WorkScheduleDay[]>([]);
  const [savedSchedule, setSavedSchedule] = useState<WorkScheduleDay[]>([]);
  const [canEditCapacity, setCanEditCapacity] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const { closeDrawer } = useDrawer();

  const isReturnedActionError = (value: unknown) =>
    isActionMessageError(value) || isActionPermissionError(value);

  // Admin password change states
  const [isAdmin, setIsAdmin] = useState(false);
  const [adminNewPassword, setAdminNewPassword] = useState('');
  const [showAdminNewPassword, setShowAdminNewPassword] = useState(false);
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [passwordSuccess, setPasswordSuccess] = useState<string | null>(null);
  const [isAdminPasswordExpanded, setIsAdminPasswordExpanded] = useState(false);

  useEffect(() => {
    fetchUserDetails();
    fetchCurrentUser();
  }, [userId]);

  // Fetch available roles after user is loaded to get correct role type
  useEffect(() => {
    if (user) {
      fetchAvailableRoles();
    }
  }, [user]);

  useEffect(() => {
    if (user) {
      setReportsTo(user.reports_to || '');
    }
  }, [user]);

  useEffect(() => {
    const fetchReportsToOptions = async () => {
      try {
        const allUsers = await getAllUsers(false, 'internal');
        const filteredUsers = allUsers.filter((item) => item.user_id !== userId && !item.is_inactive);

        // Batch fetch avatar URLs
        const userIds = filteredUsers.map((u) => u.user_id);
        let avatarUrls: Record<string, string | null> = {};
        if (userIds.length > 0 && filteredUsers[0]?.tenant) {
          const result = await getUserAvatarUrlsBatchAction(userIds, filteredUsers[0].tenant);
          if (result && typeof (result as Map<string, string | null>).forEach === 'function') {
            (result as Map<string, string | null>).forEach((value, key) => {
              avatarUrls[key] = value;
            });
          } else {
            avatarUrls = result as unknown as Record<string, string | null>;
          }
        }

        const options: SelectOption[] = filteredUsers.map((item) => {
          const displayName = [item.first_name, item.last_name].filter(Boolean).join(' ').trim();
          const nameLabel = displayName || item.email;
          const avatarUrl = avatarUrls[item.user_id] ?? null;
          return {
            value: item.user_id,
            label: (
              <span className="flex items-center gap-toolbar">
                <UserAvatar
                  userId={item.user_id}
                  userName={nameLabel}
                  avatarUrl={avatarUrl}
                  size="xs"
                />
                <span className={item.is_inactive ? 'text-muted-foreground' : ''}>
                  {item.is_inactive ? `${nameLabel} ${t('userDetails.status.inactiveTag')}` : nameLabel}
                </span>
              </span>
            ),
            textValue: item.is_inactive ? `${nameLabel} ${t('userDetails.status.inactiveTag')}` : nameLabel,
            is_inactive: item.is_inactive,
          };
        });
        setReportsToOptions(options);
      } catch (err) {
        console.error('Error fetching reports_to options:', err);
      }
    };

    fetchReportsToOptions();
  }, [userId]);

  const fetchCurrentUser = async () => {
    try {
      const user = await getCurrentUser();
      setCurrentUser(user);
      if (user) {
        // Fetch roles using policyActions to ensure proper tenant context
        const userRoles = await getUserRoles(user.user_id);
        setIsAdmin(userRoles.some(role => role.role_name.toLowerCase() === 'admin'));
      }
    } catch (err) {
      console.error('Error fetching current user:', err);
    }
  };

  const fetchUserDetails = async () => {
    try {
      setLoading(true);
      setError(null);
      const fetchedUser = await findUserById(userId);
      if (fetchedUser) {
        const userRoles = await getUserRoles(userId);
        const userWithRoles: IUserWithRoles = { ...fetchedUser, roles: userRoles };
        setUser(userWithRoles);
        setFirstName(userWithRoles.first_name || '');
        setLastName(userWithRoles.last_name || '');
        setEmail(userWithRoles.email);
        setIsActive(!userWithRoles.is_inactive);
        setRoles(userRoles);
        try {
          const [capacityResult, scheduleResult] = await Promise.all([
            getUserCapacity(userId),
            getUserWorkSchedule(userId),
          ]);
          if (capacityResult.success && capacityResult.data) {
            const capacity = capacityResult.data.maxWeeklyCapacity ?? null;
            setSavedCapacity(capacity);
            setWeeklyCapacity(capacity ?? undefined);
          }
          if (scheduleResult.success && scheduleResult.data) {
            setSavedSchedule(scheduleResult.data.days);
            setWorkSchedule(scheduleResult.data.days);
          }
          // Both actions report the same right; either failing to load leaves
          // this false, so the section stays hidden rather than half-usable.
          setCanEditCapacity(
            Boolean(capacityResult.data?.canEdit) && Boolean(scheduleResult.data?.canEdit),
          );
        } catch (capacityErr) {
          console.error('Error fetching user capacity:', capacityErr);
        }
      } else {
        setError(t('userDetails.messages.error.userNotFound'));
      }
    } catch (err) {
      console.error('Error fetching user details:', err);
      setError(t('userDetails.messages.error.loadFailed'));
    } finally {
      setLoading(false);
    }
  };

  const fetchAvailableRoles = async () => {
    try {
      const allRoles = await getRoles();
      // Filter roles based on user type
      if (user) {
        const isClientUser = user.user_type === 'client';
        const filteredRoles = isClientUser 
          ? allRoles.filter(role => role.client)
          : allRoles.filter(role => role.msp);
        setAvailableRoles(filteredRoles);
      } else {
        // Default to MSP roles if user not loaded yet
        const mspRoles = allRoles.filter(role => role.msp);
        setAvailableRoles(mspRoles);
      }
    } catch (err) {
      console.error('Error fetching available roles:', err);
      setError(t('userDetails.messages.error.loadFailed'));
    }
  };

  const handleAddRole = async () => {
    if (!user || !selectedRole) return;

    try {
      const result = await assignRoleToUser(user.user_id, selectedRole);
      if (isReturnedActionError(result)) {
        toast.error(getErrorMessage(result));
        return;
      }
      const updatedRoles = await getUserRoles(user.user_id);
      setRoles(updatedRoles);
      setSelectedRole('');
      toast.success(t('userDetails.messages.success.roleAdded'));
    } catch (err) {
      console.error('Error adding role:', err);
      const isPermissionError = err instanceof Error && err.message.toLowerCase().includes('permission denied');
      toast.error(isPermissionError
        ? t('userDetails.messages.error.permissionDenied')
        : t('userDetails.messages.error.addRoleFailed'));
    }
  };

  const handleRemoveRole = async (roleId: string) => {
    if (!user) return;

    try {
      const result = await removeRoleFromUser(user.user_id, roleId);
      if (isReturnedActionError(result)) {
        toast.error(getErrorMessage(result));
        return;
      }
      const updatedRoles = await getUserRoles(user.user_id);
      setRoles(updatedRoles);
      toast.success(t('userDetails.messages.success.roleRemoved'));
    } catch (err) {
      console.error('Error removing role:', err);
      const isPermissionError = err instanceof Error && err.message.toLowerCase().includes('permission denied');
      toast.error(isPermissionError
        ? t('userDetails.messages.error.permissionDenied')
        : t('userDetails.messages.error.removeRoleFailed'));
    }
  };

  const readSeatAvailability = async (): Promise<UserSeatAvailability | null> => {
    try {
      return await getUserSeatAvailabilityAction();
    } catch (err) {
      console.error('Error fetching seat availability:', err);
      return null;
    }
  };

  // The drawer may hold unsaved edits, so the purchase page opens in a new tab.
  const showSeatLimitToast = (message: string, availability: UserSeatAvailability | null) => {
    toast.error(
      <LicenseLimitMessage message={message} access={availability} buttonId="user-details-add-licenses-btn" t={t} />,
      { duration: 10000 }
    );
  };

  // Hosted installs ask the seat check itself; elsewhere the license count decides, as before.
  const seatLimitBlocksActivation = async (): Promise<boolean> => {
    const availability = await readSeatAvailability();
    if (availability?.purchaseInApp) {
      if (availability.createRefusal !== 'LICENSE_LIMIT_REACHED') return false;
      showSeatLimitToast(t('users.messages.error.licenseLimit'), availability);
      return true;
    }
    const licenseResult = await getLicenseUsageAction();
    if (licenseResult.success && licenseResult.data) {
      const { limit, remaining } = licenseResult.data;
      if (limit !== null && remaining === 0) {
        toast.error(t('users.messages.error.licenseLimit'));
        return true;
      }
    }
    return false;
  };

  const handleSave = async () => {
    if (user) {
      try {
        // Check license limit if trying to activate an MSP user
        if (user.user_type === 'internal' && user.is_inactive && isActive) {
          if (await seatLimitBlocksActivation()) return;
        }

        // Validate the capacity before any write, so an unparseable value can't
        // land after the user fields have already been saved.
        const parsedCapacity = parseWeeklyCapacityHours(weeklyCapacity);
        if (!parsedCapacity.ok) {
          toast.error(t('userDetails.messages.error.invalidCapacity'));
          return;
        }

        const parsedSchedule = parseWorkSchedule(workSchedule);
        if (!parsedSchedule.ok) {
          toast.error(t('userDetails.messages.error.invalidWorkSchedule'));
          return;
        }

        const updatedUserData: Partial<IUser> = {
          first_name: firstName,
          last_name: lastName,
          email: email,
          is_inactive: !isActive,
          reports_to: reportsTo || null,
        };

        const result = await updateUser(user.user_id, updatedUserData);
        if (!result.success) {
          const errorKeys: Partial<Record<typeof result.code, string>> = {
            EMAIL_ALREADY_EXISTS: 'userDetails.messages.error.emailAlreadyExists',
            REPORTS_TO_SELF: 'userDetails.messages.error.reportsToSelf',
            REPORTS_TO_CYCLE: 'userDetails.messages.error.reportsToCycle',
            SCIM_MANAGED_INACTIVE: 'userDetails.messages.error.scimManagedInactive',
            INVALID_TIMEZONE: 'userDetails.messages.error.invalidTimezone',
            PERMISSION_DENIED: 'userDetails.messages.error.permissionDenied',
            INVALID_ACTIVE_STATE: 'userDetails.messages.error.updateFailed',
            LICENSE_LIMIT_REACHED: 'users.messages.error.licenseLimitReached',
            SOLO_PLAN_LIMIT: 'users.messages.error.soloPlanLimit',
            USER_UPDATE_FAILED: 'userDetails.messages.error.updateFailed',
          };
          const message = errorKeys[result.code] ? t(errorKeys[result.code] as string, { defaultValue: result.error }) : result.error;
          if (result.code === 'LICENSE_LIMIT_REACHED') {
            showSeatLimitToast(message, await readSeatAvailability());
          } else {
            toast.error(message);
          }
          return;
        }
        if (result.user) {
          if (canEditCapacity && parsedCapacity.value !== savedCapacity) {
            const capacityResult = await updateUserCapacity(user.user_id, parsedCapacity.value);
            if (!capacityResult.success) {
              toast.error(capacityResult.error || t('userDetails.messages.error.updateFailed'));
              return;
            }
            setSavedCapacity(parsedCapacity.value);
          }
          if (canEditCapacity && JSON.stringify(parsedSchedule.value) !== JSON.stringify(savedSchedule)) {
            const scheduleResult = await updateUserWorkSchedule(user.user_id, parsedSchedule.value);
            if (!scheduleResult.success) {
              toast.error(scheduleResult.error || t('userDetails.messages.error.updateFailed'));
              return;
            }
            setSavedSchedule(parsedSchedule.value);
          }
          setUser(result.user);
          onUpdate();
          closeDrawer();
          toast.success(t('userDetails.messages.success.userUpdated'));
        } else {
          setError(t('userDetails.messages.error.updateUserNotFound'));
        }
      } catch (err) {
        console.error('Error updating user:', err);
        setError(t('userDetails.messages.error.updateFailed'));
      }
    }
  };

  const handleAdminChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setPasswordError(null);
    setPasswordSuccess(null);

    if (adminNewPassword.length < 8) {
      setPasswordError(t('userDetails.messages.error.passwordTooShort'));
      return;
    }

    try {
      const result = await adminChangeUserPassword(userId, adminNewPassword);
      if (result.success) {
        setPasswordSuccess(t('userDetails.messages.success.passwordChanged'));
        setAdminNewPassword('');
        // Collapse the form after successful password change
        setTimeout(() => {
          setIsAdminPasswordExpanded(false);
          setPasswordSuccess(null);
        }, 2000);
      } else {
        setPasswordError(result.error || t('userDetails.messages.error.passwordChangeFailed'));
      }
    } catch (err) {
      setPasswordError(t('userDetails.messages.error.passwordChangeError'));
    }
  };

  const isOwnProfile = currentUser?.user_id === userId;

  if (loading) {
    return (
      <div>
        <span className="text-sm">{t('userDetails.loading')}</span>
      </div>
    );
  }

  if (error) {
    return (
      <div>
        <span className="text-sm text-red-600 dark:text-red-400">{t('userDetails.errorWithMessage', { defaultValue: 'Error: {{message}}', message: error })}</span>
      </div>
    );
  }

  if (!user) {
    return (
      <div>
        <span className="text-sm">{t('userDetails.messages.error.userNotFound')}</span>
      </div>
    );
  }

  const availableRoleOptions = availableRoles
    .filter((role: IRole): boolean => !roles.some(userRole => userRole.role_id === role.role_id))
    .map((role: IRole): { value: string; label: string } => ({
      value: role.role_id,
      label: role.role_name
    }));

  return (
    <div className="space-y-field">
      <DrawerHeader title={t('userDetails.title')} />
      
      <div className="flex flex-col gap-field">
        <div>
          <label className="text-sm font-medium mb-label block">
            {t('userDetails.fields.firstName.label')}
          </label>
          <Input
            type="text"
            value={firstName}
            onChange={(e) => setFirstName(e.target.value)}
            placeholder={t('userDetails.fields.firstName.placeholder')}
            className="w-full"
          />
        </div>

        <div>
          <label className="text-sm font-medium mb-label block">
            {t('userDetails.fields.lastName.label')}
          </label>
          <Input
            type="text"
            value={lastName}
            onChange={(e) => setLastName(e.target.value)}
            placeholder={t('userDetails.fields.lastName.placeholder')}
            className="w-full"
          />
        </div>

        <div>
          <label className="text-sm font-medium mb-label block">
            {t('userDetails.fields.email.label')}
          </label>
          <Input
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder={t('userDetails.fields.email.placeholder')}
            className="w-full"
          />
        </div>

        <div>
          <label className="text-sm font-medium mb-label block">
            {t('userDetails.fields.reportsTo.label')}
          </label>
          <CustomSelect
            options={reportsToOptions}
            value={reportsTo}
            onValueChange={setReportsTo}
            className="w-full"
            placeholder={t('userDetails.fields.reportsTo.placeholder')}
            allowClear
          />
        </div>

        {/* Hidden outright rather than disabled when the viewer cannot save:
            these two fields are one unit with one Save button, and a filled-in
            form that is refused on submit is worse than an absent one. */}
        {canEditCapacity && (
        <>
        <div>
          <label className="text-sm font-medium mb-label block">
            {t('userDetails.fields.workSchedule.label')}
          </label>
          {workSchedule.length === 0 ? (
            <Button
              id="user-work-schedule-add"
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setWorkSchedule(defaultWorkSchedule())}
            >
              {t('userDetails.fields.workSchedule.setHours')}
            </Button>
          ) : (
            <div className="space-y-fact">
              {WORK_WEEK_ORDER.map((dayOfWeek) => {
                const day = workSchedule.find((entry) => entry.dayOfWeek === dayOfWeek);
                if (!day) return null;
                const update = (patch: Partial<WorkScheduleDay>) =>
                  setWorkSchedule((current) =>
                    current.map((entry) => (entry.dayOfWeek === dayOfWeek ? { ...entry, ...patch } : entry)),
                  );
                return (
                  <div key={dayOfWeek} className="flex items-center gap-toolbar">
                    <Checkbox
                      id={`user-work-schedule-working-${dayOfWeek}`}
                      label={t(`userDetails.fields.workSchedule.days.${dayOfWeek}`)}
                      checked={day.isWorking}
                      onChange={(e) => update({ isWorking: e.target.checked })}
                      containerClassName="w-32"
                    />
                    <TimePicker
                      id={`user-work-schedule-start-${dayOfWeek}`}
                      value={day.startTime}
                      disabled={!day.isWorking}
                      onChange={(startTime) => update({ startTime })}
                      className="w-32"
                    />
                    <TimePicker
                      id={`user-work-schedule-end-${dayOfWeek}`}
                      value={day.endTime}
                      disabled={!day.isWorking}
                      onChange={(endTime) => update({ endTime })}
                      className="w-32"
                    />
                  </div>
                );
              })}
              <div className="flex items-center justify-between pt-1">
                <span className="text-xs text-muted-foreground">
                  {t('userDetails.fields.workSchedule.weeklyTotal', { hours: weeklyScheduledHours(workSchedule) })}
                </span>
                <Button
                  id="user-work-schedule-clear"
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => setWorkSchedule([])}
                >
                  {t('userDetails.fields.workSchedule.clear')}
                </Button>
              </div>
            </div>
          )}
          <span className="text-xs text-muted-foreground mt-help block">
            {t('userDetails.fields.workSchedule.help')}
          </span>
        </div>

        <div>
          <label className="text-sm font-medium mb-label block">
            {t('userDetails.fields.weeklyCapacity.label')}
          </label>
          <NumericInput
            id="user-weekly-capacity"
            className="w-full"
            maxDecimals={0}
            min={0}
            value={weeklyCapacity}
            onChange={setWeeklyCapacity}
          />
          <span className="text-xs text-muted-foreground mt-help block">
            {t('userDetails.fields.weeklyCapacity.help')}
          </span>
        </div>
        </>
        )}

        {/* Last Login Info */}
        {user?.last_login_at && (
          <div className="p-tile rounded-lg border bg-[rgb(var(--color-border-50))]">
            <label className="text-sm font-medium block mb-label">
              {t('userDetails.fields.lastLogin')}
            </label>
            <span className="text-sm text-muted-foreground block">
              {new Date(user.last_login_at).toLocaleDateString('en-US', {
                year: 'numeric',
                month: 'short',
                day: 'numeric',
                hour: '2-digit',
                minute: '2-digit'
              })}
            </span>
            {user.last_login_method && (
              <span className="text-xs text-muted-foreground block mt-1">
                {t('users.table.viaMethod', { method: user.last_login_method })}
              </span>
            )}
          </div>
        )}

        <div>
          <label className="text-sm font-medium mb-label block">
            {t('userDetails.fields.roles')}
          </label>
          <div className="space-y-2">
            {roles.map((role: IRole): React.JSX.Element => {
              // A capability-owned role is shown, never offered for removal: its owner assigns and removes it.
              if (isManagedRole(role)) {
                return (
                  <div key={role.role_id} className="space-y-2 p-2 bg-[rgb(var(--color-border-50))] rounded">
                    <div className="flex items-center gap-toolbar">
                      <span className="text-sm">{role.role_name}</span>
                      <ManagedRoleBadge role={role} />
                    </div>
                    <ManagedRoleNotice role={role} />
                  </div>
                );
              }
              // The server refuses to leave a user with no role; don't offer it.
              const isOnlyRole = roles.length === 1;
              const removeButton = (
                <Button
                  id={`remove-role-${role.role_id}`}
                  variant="ghost"
                  onClick={(e) => {
                    if (isOnlyRole) {
                      e.preventDefault();
                      e.stopPropagation();
                      return;
                    }
                    handleRemoveRole(role.role_id);
                  }}
                  className={`text-destructive hover:text-destructive${isOnlyRole ? ' cursor-not-allowed opacity-50' : ''}`}
                  aria-disabled={isOnlyRole || undefined}
                >
                  {t('userDetails.actions.removeRole')}
                </Button>
              );
              return (
                <div key={role.role_id} className="flex items-center justify-between p-2 bg-[rgb(var(--color-border-50))] rounded">
                  <span className="text-sm">{role.role_name}</span>
                  {isOnlyRole
                    ? <Tooltip content={t('errors.roles.lastRole')}>{removeButton}</Tooltip>
                    : removeButton}
                </div>
              );
            })}
          </div>
          <div className="mt-2 flex gap-toolbar">
            <CustomSelect
              options={availableRoleOptions}
              value={selectedRole}
              onValueChange={setSelectedRole}
              className="flex-1"
              placeholder={t('userDetails.actions.selectRoleToAdd')}
            />
            {selectedRole && (
              <CreateButton
                id={`add-role-btn`}
                onClick={handleAddRole}
                variant="default"
                label={t('userDetails.actions.addRole')}
              />
            )}
          </div>
        </div>

        <div className="flex items-center justify-between py-list-row">
          <div className="flex-1">
            <span className="text-sm font-medium">{t('userDetails.fields.status')}</span>
            <span className="text-sm text-muted-foreground block">{t('userDetails.fields.statusHelp')}</span>
          </div>
          <div className="flex items-center gap-toolbar">
            <span className="text-sm text-muted-foreground">
              {isActive ? t('userDetails.status.active') : t('userDetails.status.inactive')}
            </span>
            <Switch
              checked={isActive}
              onCheckedChange={async (checked) => {
                // Check license limit if trying to activate an MSP user
                if (user && user.user_type === 'internal' && user.is_inactive && checked) {
                  if (await seatLimitBlocksActivation()) return;
                }
                setIsActive(checked);
              }}
            />
          </div>
        </div>

      {/* Client portfolio: MSP users only; bundles with a client_portfolio rule read it */}
      {isMspPrincipalUserType(user.user_type) && <UserClientPortfolioEditor userId={user.user_id} />}

      {/* Password Change Section */}
      {isOwnProfile ? (
        <CollapsiblePasswordChangeForm />
      ) : isAdmin && (
        <Card className="mt-block">
          <div className="p-tile">
            <button
              type="button"
              onClick={() => setIsAdminPasswordExpanded(!isAdminPasswordExpanded)}
              className="w-full flex items-center justify-between text-left hover:bg-[rgb(var(--color-border-50))] p-2 rounded-md transition-colors"
            >
              <span className="text-base font-medium">{t('userDetails.dialog.setPassword.title')}</span>
              {isAdminPasswordExpanded ? (
                <ChevronUp className="h-5 w-5 text-[rgb(var(--color-text-500))]" />
              ) : (
                <ChevronDown className="h-5 w-5 text-[rgb(var(--color-text-500))]" />
              )}
            </button>
          </div>
          {isAdminPasswordExpanded && (
            <div className="px-4 pb-block">
              <form onSubmit={handleAdminChangePassword} className="space-y-field">
                <div>
                  <label className="text-sm font-medium mb-label block">
                    {t('userDetails.fields.newPassword')}
                  </label>
                  <div className="relative">
                    <Input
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
                        <Eye className="h-5 w-5 text-[rgb(var(--color-text-400))]" />
                      ) : (
                        <EyeOff className="h-5 w-5 text-[rgb(var(--color-text-400))]" />
                      )}
                    </button>
                  </div>
                </div>
                <Button id='set-password-btn' type="submit" variant="default">
                  {t('userDetails.actions.setPassword')}
                </Button>
              </form>
            </div>
          )}
        </Card>
      )}

        {passwordError && (
          <span className="text-sm text-red-600 dark:text-red-400 mt-2">
            {passwordError}
          </span>
        )}

        {passwordSuccess && (
          <span className="text-sm text-green-600 dark:text-green-400 mt-2">
            {passwordSuccess}
          </span>
        )}
      </div>

      <DrawerFooter>
        <FormActions
          id="user-details"
          cancelId="close-button"
          saveId="save-changes-btn"
          mode="edit"
          onCancel={closeDrawer}
          onSave={handleSave}
        />
      </DrawerFooter>
    </div>
  );
};

export default UserDetails;
