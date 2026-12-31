'use client';

import React, { useState, useRef, useEffect, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { FocusScope } from '@radix-ui/react-focus-scope';
import { IUser, ITeam, isInteractiveUserType } from '@alga-psa/types';
import { ChevronDown, Search } from 'lucide-react';
import UserAvatar from './UserAvatar';
import TeamAvatar from './TeamAvatar';
import { AutomationProps, ButtonComponent, ContainerComponent } from '../ui-reflection/types';
import { Input } from './Input';
import { Button } from './Button';
import { FormFieldBoundary, useFormFieldButton } from './FormFieldContext';
import { useAutomationIdAndRegister } from '../ui-reflection/useAutomationIdAndRegister';
import { useRegisterUIComponent } from '../ui-reflection/useRegisterUIComponent';
import { CommonActions } from '../ui-reflection/actionBuilders';
import type { GetUserAvatarUrlsBatch } from './UserPicker';
import { useTranslation } from '../lib/i18n/client';
import { truncateTeamDescription } from '../lib/utils';

export type GetTeamAvatarUrlsBatch = (teamIds: string[], tenant: string) => Promise<Map<string, string | null>>;

interface UserAndTeamPickerProps {
  id?: string;
  label?: string;
  value: string;
  onValueChange: (value: string) => void;
  onTeamSelect?: (teamId: string) => void | Promise<void>;
  size?: 'xs' | 'sm' | 'lg';
  users: IUser[];
  teams: ITeam[];
  getUserAvatarUrlsBatch?: GetUserAvatarUrlsBatch;
  getTeamAvatarUrlsBatch?: GetTeamAvatarUrlsBatch;
  // Pre-fetched avatar URLs supplied by the caller (e.g. a list/board that has
  // already batch-loaded every assignee's avatar in a single request). When an
  // id is present here the picker uses it for the collapsed display and skips
  // its own per-instance fetch, which avoids a flood of one-avatar requests
  // when many pickers mount at once.
  initialUserAvatarUrls?: Record<string, string | null>;
  initialTeamAvatarUrls?: Record<string, string | null>;
  disabled?: boolean;
  className?: string;
  labelStyle?: 'bold' | 'medium' | 'normal' | 'none';
  buttonWidth?: 'fit' | 'full';
  placeholder?: string;
  userTypeFilter?: string | string[] | null;
  modal?: boolean;
  /**
   * Hide the built-in "Not assigned" option. Pickers that only add a recipient
   * (e.g. calendar sharing) must not offer a clear-to-none choice. Defaults to
   * false so every existing consumer keeps today's behavior.
   */
  hideNotAssignedOption?: boolean;
  /**
   * Lists the named users under their own heading after everyone else, in the order given. A user
   * in no group stays in the main list; an id that is not in `users` is ignored. Groups are
   * display only: search, selection and filtering apply to every user as before.
   */
  userGroups?: ReadonlyArray<{ label: string; userIds: readonly string[] }>;
}

interface OptionButtonProps {
  id: string;
  label: string;
  onClick: (e: React.MouseEvent) => void;
  className?: string;
  children: React.ReactNode;
  parentId: string;
}

const OptionButton = ({ id, label, onClick, className, children, parentId }: OptionButtonProps) => {
  useRegisterUIComponent<ButtonComponent>({
    type: 'button',
    id,
    label: `${parentId} - ${label}`,
    actions: [CommonActions.click()]
  }, parentId);

  return (
    <div
      data-automation-id={id}
      data-automation-type="button"
      className={className}
      onClick={onClick}
    >
      {children}
    </div>
  );
};

const UserAndTeamPicker = ({
  id,
  label,
  value,
  onValueChange,
  onTeamSelect,
  size = 'sm',
  users,
  teams,
  getUserAvatarUrlsBatch,
  getTeamAvatarUrlsBatch,
  initialUserAvatarUrls,
  initialTeamAvatarUrls,
  disabled,
  className,
  labelStyle = 'bold',
  buttonWidth = 'fit',
  placeholder,
  userTypeFilter = 'internal',
  modal = true,
  hideNotAssignedOption = false,
  userGroups,
  'data-automation-id': dataAutomationId,
  'data-automation-type': dataAutomationType = 'user-and-team-picker'
}: UserAndTeamPickerProps & AutomationProps) => {
  const { t } = useTranslation('common');
  const unknownLead = t('pickers.unknownLead', 'Unknown lead');
  const notAssignedLabel = t('pickers.notAssigned', 'Not assigned');
  const resolvedPlaceholder = placeholder ?? notAssignedLabel;
  const [isOpen, setIsOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [dropdownPosition, setDropdownPosition] = useState<'bottom' | 'top'>('bottom');
  const [dropdownCoords, setDropdownCoords] = useState<{ top: number; left: number; width: number }>({ top: 0, left: 0, width: 220 });
  const [avatarUrls, setAvatarUrls] = useState<Record<string, string | null>>({});
  const [teamAvatarUrls, setTeamAvatarUrls] = useState<Record<string, string | null>>({});
  const fetchedUserIdsRef = useRef<Set<string>>(new Set());
  const fetchedTeamIdsRef = useRef<Set<string>>(new Set());
  const containerRef = useRef<HTMLDivElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  const pickerId = dataAutomationId || 'user-and-team-picker';

  // Resolve an avatar URL preferring locally-fetched values, then any
  // caller-supplied pre-fetched map. Returns null when unknown.
  const resolveUserAvatar = (userId: string): string | null =>
    avatarUrls[userId] ?? initialUserAvatarUrls?.[userId] ?? null;
  const resolveTeamAvatar = (teamId: string): string | null =>
    teamAvatarUrls[teamId] ?? initialTeamAvatarUrls?.[teamId] ?? null;

  const applyUserTypeFilter = (user: IUser) => {
    if (userTypeFilter === null) return isInteractiveUserType(user.user_type); // all interactive types only
    if (Array.isArray(userTypeFilter)) return userTypeFilter.includes(user.user_type);
    return user.user_type === userTypeFilter;
  };

  const currentUser = users.find(user => user.user_id === value && applyUserTypeFilter(user));
  const currentTeam = teams.find(team => team.team_id === value);

  const filteredUsers = users
    .filter(user => applyUserTypeFilter(user) && !user.is_inactive)
    .filter(user => {
      if (!searchQuery) return true;
      const fullName = `${user.first_name || ''} ${user.last_name || ''}`.trim().toLowerCase();
      return fullName.includes(searchQuery.toLowerCase());
    })
    .sort((a, b) => {
      const nameA = `${a.first_name || ''} ${a.last_name || ''}`.trim().toLowerCase();
      const nameB = `${b.first_name || ''} ${b.last_name || ''}`.trim().toLowerCase();
      return nameA.localeCompare(nameB);
    });

  const teamEntries = teams || [];
  const filteredTeams = teamEntries
    .filter(team => {
      if (!searchQuery) return true;
      const needle = searchQuery.toLowerCase();
      const leadName = getTeamLeadName(team, unknownLead).toLowerCase();
      return `${team.team_name || ''}`.toLowerCase().includes(needle)
        || leadName.includes(needle)
        || (team.description || '').toLowerCase().includes(needle);
    })
    .sort((a, b) => (a.team_name || '').localeCompare(b.team_name || ''));

  const selectedLabel = currentUser
    ? `${currentUser.first_name || ''} ${currentUser.last_name || ''}`.trim() || t('pickers.unnamedUser', 'Unnamed user')
    : currentTeam
      ? currentTeam.team_name || t('pickers.unnamedTeam', 'Unnamed team')
      : resolvedPlaceholder;
  const hasSelection = Boolean(currentUser || currentTeam);

  useEffect(() => {
    if (!getTeamAvatarUrlsBatch || teamEntries.length === 0) {
      return;
    }

    const tenant = currentTeam?.tenant || teamEntries[0]?.tenant;
    if (!tenant) {
      return;
    }

    const teamIds = new Set<string>();

    if (currentTeam?.team_id) {
      teamIds.add(currentTeam.team_id);
    }

    if (isOpen) {
      teamEntries.forEach((team) => teamIds.add(team.team_id));
    }

    const teamIdsToFetch = Array.from(teamIds).filter(
      (teamId) => !fetchedTeamIdsRef.current.has(teamId)
        && teamAvatarUrls[teamId] === undefined
        && initialTeamAvatarUrls?.[teamId] === undefined
    );

    if (teamIdsToFetch.length === 0) {
      return;
    }

    const fetchTeamAvatars = async () => {
      try {
        const map = await getTeamAvatarUrlsBatch(teamIdsToFetch, tenant);
        const record: Record<string, string | null> = {};
        map.forEach((value, key) => {
          record[key] = value;
        });
        teamIdsToFetch.forEach((teamId) => fetchedTeamIdsRef.current.add(teamId));
        setTeamAvatarUrls((prev) => ({ ...prev, ...record }));
      } catch (error) {
        console.error('Error fetching team avatar URLs:', error);
      }
    };

    void fetchTeamAvatars();
  }, [currentTeam, isOpen, teamEntries, getTeamAvatarUrlsBatch, teamAvatarUrls, initialTeamAvatarUrls]);

  useRegisterUIComponent<ContainerComponent>({
    type: 'container',
    id: pickerId,
    label: label || 'User and Team Picker'
  }, 'client-details');

  const { automationIdProps: pickerProps, updateMetadata } = useAutomationIdAndRegister<ButtonComponent>({
    type: 'button',
    id: `${pickerId}-trigger`,
    label: `${label} - ${selectedLabel}`,
    disabled
  }, [CommonActions.click()]);
  const triggerId = id || pickerProps['data-automation-id'] || 'user-and-team-picker-button';
  const field = useFormFieldButton(triggerId);

  useEffect(() => {
    if (updateMetadata) {
      updateMetadata({
        label,
        disabled
      });
    }
  }, [value, label, disabled, updateMetadata]);

  useEffect(() => {
    if (!users.length) return;
    if (!getUserAvatarUrlsBatch) return;

    const tenant = currentUser?.tenant || users[0]?.tenant;
    if (!tenant) return;

    const fetchAvatarUrls = async () => {
      const userIds = new Set<string>();

      if (currentUser?.user_id) {
        userIds.add(currentUser.user_id);
      }

      if (isOpen) {
        filteredUsers.slice(0, 20).forEach(user => userIds.add(user.user_id));
      }

      const userIdsToFetch = Array.from(userIds).filter(
        userId => !fetchedUserIdsRef.current.has(userId)
          && avatarUrls[userId] === undefined
          && initialUserAvatarUrls?.[userId] === undefined
      );

      if (userIdsToFetch.length === 0) return;

      userIdsToFetch.forEach(userId => fetchedUserIdsRef.current.add(userId));

      try {
        const avatarUrlsResponse = await getUserAvatarUrlsBatch(userIdsToFetch, tenant);
        const resolveUrl = (userId: string): string | null => {
          if (avatarUrlsResponse && typeof (avatarUrlsResponse as Map<string, string | null>).get === 'function') {
            return (avatarUrlsResponse as Map<string, string | null>).get(userId) ?? null;
          }
          return (avatarUrlsResponse as Record<string, string | null>)[userId] ?? null;
        };
        const results = userIdsToFetch.map(userId => ({
          userId,
          url: resolveUrl(userId)
        }));

        if (results.length > 0) {
          setAvatarUrls(prev => {
            const newUrls = { ...prev };
            results.forEach(result => {
              if (result && result.userId) {
                newUrls[result.userId] = result.url;
              }
            });
            return newUrls;
          });
        }
      } catch (error) {
        console.error('Error fetching avatar URLs:', error);
      }
    };

    void fetchAvatarUrls();
  }, [currentUser, isOpen, filteredUsers, users, getUserAvatarUrlsBatch, avatarUrls, initialUserAvatarUrls]);

  useEffect(() => {
    if (!isOpen) return;

    const handleClickOutside = (event: MouseEvent) => {
      const target = event.target as Node;
      const isInsideDropdown = dropdownRef.current?.contains(target);
      const isInsideButton = buttonRef.current?.contains(target);

      if (!isInsideDropdown && !isInsideButton) {
        setIsOpen(false);
      }
    };

    document.addEventListener('mousedown', handleClickOutside, true);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside, true);
    };
  }, [isOpen]);

  useEffect(() => {
    if (isOpen && searchInputRef.current) {
      setTimeout(() => {
        searchInputRef.current?.focus();
      }, 10);
    }
  }, [isOpen]);

  // Escape belongs to the top-most layer: while this dropdown is open it must
  // dismiss the list only. Radix dismissable layers (Dialog, Drawer) listen for
  // Escape on `document` in the capture phase, so a React handler on the search
  // box cannot stop them and the surrounding dialog closed too - taking any
  // unsaved edits with it. A window-capture listener runs first.
  useEffect(() => {
    if (!isOpen) return;

    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      setIsOpen(false);
    };

    window.addEventListener('keydown', handleEscape, true);
    return () => window.removeEventListener('keydown', handleEscape, true);
  }, [isOpen]);

  const updateDropdownPosition = useCallback(() => {
    if (!buttonRef.current) return;

    const buttonRect = buttonRef.current.getBoundingClientRect();
    const viewportHeight = window.innerHeight;
    const spaceBelow = viewportHeight - buttonRect.bottom;
    const spaceAbove = buttonRect.top;

    const baseHeight = 40 + 20 + 36;
    const itemsHeight = Math.min(filteredUsers.length + filteredTeams.length, 6) * 36;
    const estimatedDropdownHeight = baseHeight + itemsHeight + 10;

    const dropdownWidth = Math.max(buttonRect.width, 240);

    if (spaceBelow < 250 || spaceBelow < estimatedDropdownHeight) {
      if (spaceAbove > 150) {
        setDropdownPosition('top');
        setDropdownCoords({
          top: buttonRect.top - 2,
          left: buttonRect.left,
          width: dropdownWidth
        });
      } else {
        setDropdownPosition('bottom');
        setDropdownCoords({
          top: buttonRect.bottom + 2,
          left: buttonRect.left,
          width: dropdownWidth
        });
      }
    } else {
      setDropdownPosition('bottom');
      setDropdownCoords({
        top: buttonRect.bottom + 2,
        left: buttonRect.left,
        width: dropdownWidth
      });
    }
  }, [filteredUsers.length, filteredTeams.length]);

  useEffect(() => {
    if (isOpen) {
      updateDropdownPosition();
      window.addEventListener('scroll', updateDropdownPosition, true);
      window.addEventListener('resize', updateDropdownPosition);
      return () => {
        window.removeEventListener('scroll', updateDropdownPosition, true);
        window.removeEventListener('resize', updateDropdownPosition);
      };
    }
  }, [isOpen, updateDropdownPosition]);

  const toggleDropdown = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();

    if (!disabled) {
      setIsOpen(!isOpen);
      if (!isOpen) {
        setSearchQuery('');
      }
    }
  };

  const handleSelectUser = (userId: string) => {
    onValueChange(userId === 'unassigned' ? '' : userId);
    setIsOpen(false);
  };

  const handleSelectTeam = async (teamId: string) => {
    if (onTeamSelect) {
      await onTeamSelect(teamId);
    }
    setIsOpen(false);
  };

  const renderUserOption = (user: IUser): React.JSX.Element => {
    const userName = `${user.first_name || ''} ${user.last_name || ''}`.trim() || t('pickers.unnamedUser', 'Unnamed user');
    return (
      <OptionButton
        key={user.user_id}
        id={`${pickerId}-option-${user.user_id}`}
        label={userName}
        onClick={() => handleSelectUser(user.user_id)}
        className="relative flex items-center px-3 py-2 text-sm rounded cursor-pointer hover:bg-[rgb(var(--color-primary-500)/0.08)] focus:bg-[rgb(var(--color-primary-500)/0.08)] text-gray-900"
        parentId={pickerId}
      >
        <div className="flex items-center gap-2">
          <UserAvatar
            userId={user.user_id}
            userName={userName}
            avatarUrl={resolveUserAvatar(user.user_id)}
            size="xs"
          />
          <span>{userName}</span>
        </div>
      </OptionButton>
    );
  };

  const dropdownContent = (
    // The dropdown is portaled to document.body, so inside a modal dialog it sits
    // outside that dialog's focus scope: without a scope of its own the dialog's
    // trap yanks focus out of the search box on the first keystroke. A nested
    // trapped scope pauses the dialog's, same as ClientPicker does.
    <FocusScope
      asChild
      loop
      trapped
      onMountAutoFocus={(event) => event.preventDefault()}
      onUnmountAutoFocus={(event) => {
        event.preventDefault();
        // Only reclaim focus when closing left it nowhere (option picked); a click
        // that landed on another field keeps it.
        if (!document.activeElement || document.activeElement === document.body) {
          buttonRef.current?.focus();
        }
      }}
    >
    <div
      ref={dropdownRef}
      className="fixed z-[10000] pointer-events-auto"
      style={{
        top: dropdownPosition === 'top' ? 'auto' : `${dropdownCoords.top}px`,
        bottom: dropdownPosition === 'top' ? `${window.innerHeight - dropdownCoords.top}px` : 'auto',
        left: `${dropdownCoords.left}px`,
        width: `${dropdownCoords.width}px`,
      }}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="bg-[rgb(var(--color-card))] rounded-md shadow-lg border border-[rgb(var(--color-border-200))] overflow-hidden w-full">
        <div className="p-2 border-b border-[rgb(var(--color-border-200))]">
          <div className="relative">
            <Input
              ref={searchInputRef}
              data-automation-id={dataAutomationId ? `${dataAutomationId}-search` : undefined}
              type="text"
              placeholder={t('pickers.searchUsersOrTeams', 'Search users or teams...')}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="w-full px-3 py-2 pl-9 text-sm border border-[rgb(var(--color-border-200))] rounded-md focus:outline-none focus:ring-2 focus:ring-[rgb(var(--color-primary-500))] focus:border-transparent"
              autoComplete="off"
            />
            <Search className="absolute left-2 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" />
          </div>
        </div>

        <div
          className="overflow-y-auto p-1"
          style={{
            maxHeight: dropdownPosition === 'bottom' ? '240px' : '280px',
            overscrollBehavior: 'contain'
          }}
          onWheel={(e) => {
            e.stopPropagation();
          }}
        >
          {/* LEVERAGE: friction user-and-team-picker-clear-option — the clear
              choice is baked into every instance; a consumer that only adds
              recipients (calendar sharing) opts out via hideNotAssignedOption
              instead of wrapping or forking this shared picker. */}
          {!hideNotAssignedOption && (
            <OptionButton
              id={`${pickerId}-option-unassigned`}
              label={notAssignedLabel}
              onClick={() => handleSelectUser('unassigned')}
              className="relative flex items-center px-3 py-2 text-sm rounded text-gray-900 cursor-pointer hover:bg-[rgb(var(--color-primary-500)/0.08)] focus:bg-[rgb(var(--color-primary-500)/0.08)]"
              parentId={pickerId}
            >
              {notAssignedLabel}
            </OptionButton>
          )}

          {(() => {
            const groupOf = new Map<string, string>();
            for (const group of userGroups ?? []) for (const userId of group.userIds) if (!groupOf.has(userId)) groupOf.set(userId, group.label);
            const ungrouped = filteredUsers.filter((user) => !groupOf.has(user.user_id));
            const groups = (userGroups ?? [])
              .map((group) => ({ label: group.label, members: filteredUsers.filter((user) => groupOf.get(user.user_id) === group.label) }))
              .filter((group) => group.members.length > 0);
            return (
              <>
                {ungrouped.map(renderUserOption)}
                {groups.map((group, groupIndex) => (
                  <React.Fragment key={`group:${group.label}`}>
                    <div
                      data-automation-id={`${pickerId}-group-${groupIndex}`}
                      className="px-3 pt-2 pb-1 text-xs uppercase text-gray-500 tracking-wide"
                    >
                      {group.label}
                    </div>
                    {group.members.map(renderUserOption)}
                  </React.Fragment>
                ))}
              </>
            );
          })()}

          {filteredTeams.length > 0 && (
            <div className="px-3 pt-2 pb-1 text-xs uppercase text-gray-500 tracking-wide">{t('pickers.teams', 'Teams')}</div>
          )}

          {filteredTeams.map((team): React.JSX.Element => {
            const leadName = getTeamLeadName(team, unknownLead);
            const memberCount = team.members?.length ?? 0;
            return (
              <OptionButton
                key={team.team_id}
                id={`${pickerId}-team-option-${team.team_id}`}
                label={team.team_name || t('pickers.unnamedTeam', 'Unnamed team')}
                onClick={() => void handleSelectTeam(team.team_id)}
                className="relative flex items-center px-3 py-2 text-sm rounded cursor-pointer hover:bg-[rgb(var(--color-primary-500)/0.08)] focus:bg-[rgb(var(--color-primary-500)/0.08)] text-gray-900"
                parentId={pickerId}
              >
                <div className="flex items-center gap-2 w-full min-w-0">
                  <TeamAvatar
                    teamId={team.team_id}
                    teamName={team.team_name || t('pickers.unnamedTeam', 'Unnamed team')}
                    avatarUrl={resolveTeamAvatar(team.team_id)}
                    size="sm"
                  />
                  <div className="flex flex-col flex-1 min-w-0">
                    <span>{team.team_name || t('pickers.unnamedTeam', 'Unnamed team')}</span>
                    <span className="text-xs text-gray-500">{t('pickers.teamMembersAndLead', { count: memberCount, lead: leadName, defaultValue: '{{count}} members · Lead: {{lead}}' })}</span>
                    {team.description && (
                      <span className="text-xs text-gray-500 truncate" title={team.description}>
                        {truncateTeamDescription(team.description)}
                      </span>
                    )}
                  </div>
                </div>
              </OptionButton>
            );
          })}

          {filteredUsers.length === 0 && filteredTeams.length === 0 && searchQuery && (
            <div className="px-3 py-2 text-sm text-gray-500">{t('form.noResults', 'No results found')}</div>
          )}
        </div>
      </div>
    </div>
    </FocusScope>
  );

  return (
    <div
      className={`relative inline-block max-w-full ${buttonWidth === 'full' ? 'w-full' : ''} ${className || ''}`}
      ref={containerRef}
    >
      {label && labelStyle !== 'none' && !field.inField && (
        <h5 className={`mb-1 ${
          labelStyle === 'bold' ? 'font-bold' :
          labelStyle === 'medium' ? 'font-medium' :
          'font-normal'
        }`}>{label}</h5>
      )}

      <Button
        {...pickerProps}
        ref={buttonRef}
        id={triggerId}
        {...field.aria}
        type="button"
        onClick={toggleDropdown}
        disabled={disabled}
        variant="outline"
        data-automation-type={dataAutomationType}
        className={`inline-flex align-top items-center justify-between rounded-lg font-medium ${
          size === 'xs'
            ? 'p-1 h-control-xs text-xs min-w-0 gap-1'
            : size === 'sm'
              // Matches CustomSelect's trigger so a row of mixed pickers reads as one control family.
              ? 'px-3 py-0 h-control-sm text-sm !font-normal !border-border'
              : 'px-3 py-0 h-control text-sm'
        } ${
          buttonWidth === 'full' ? 'w-full' : size === 'xs' ? 'w-fit' : 'w-fit min-w-[min(150px,100%)] max-w-full'
        }`}
      >
        <div className={`flex items-center flex-1 min-w-0 ${size === 'xs' ? 'gap-1' : 'gap-2'}`}>
          {currentUser && (
            <UserAvatar
              userId={currentUser.user_id}
              userName={`${currentUser.first_name || ''} ${currentUser.last_name || ''}`.trim()}
              avatarUrl={resolveUserAvatar(currentUser.user_id)}
              size={size === 'xs' ? 20 : 'xs'}
            />
          )}
          {currentTeam && (
            <TeamAvatar
              teamId={currentTeam.team_id}
              teamName={currentTeam.team_name || t('pickers.unnamedTeam', 'Unnamed team')}
              avatarUrl={resolveTeamAvatar(currentTeam.team_id)}
              size={size === 'xs' ? 20 : 'xs'}
            />
          )}
          {size !== 'xs' && (
            <span className={`truncate ${!hasSelection ? 'text-gray-400' : ''}`}>{selectedLabel}</span>
          )}
        </div>
        <ChevronDown className={size === 'xs' ? 'w-3 h-3 text-gray-500' : 'w-4 h-4 text-gray-500'} />
      </Button>

      {isOpen && typeof document !== 'undefined' && (
        <FormFieldBoundary>{createPortal(dropdownContent, document.body)}</FormFieldBoundary>
      )}
    </div>
  );
};

function getTeamLeadName(team: ITeam, unknownLead: string): string {
  if (team.members && team.members.length > 0) {
    const lead = team.members.find(member => member.role === 'lead' || member.user_id === team.manager_id);
    if (lead) {
      return `${lead.first_name || ''} ${lead.last_name || ''}`.trim() || unknownLead;
    }
  }

  if (team.manager_id) {
    const manager = team.members?.find(member => member.user_id === team.manager_id);
    if (manager) {
      return `${manager.first_name || ''} ${manager.last_name || ''}`.trim() || unknownLead;
    }
  }

  return unknownLead;
}

export default UserAndTeamPicker;
