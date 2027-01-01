// server/src/components/ui/MultiUserAndTeamPicker.tsx
'use client';

import React, { useState, useEffect, useRef, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { FocusScope } from '@radix-ui/react-focus-scope';
import UserAvatar from './UserAvatar';
import type { IUser } from '@alga-psa/types';
import { ChevronDown, X, Search, UserMinus } from 'lucide-react';
import { AutomationProps } from '../ui-reflection/types';
import type { GetUserAvatarUrlsBatch } from './UserPicker';
import { Input } from './Input';
import { Checkbox } from './Checkbox';
import { Button } from './Button';
import { FormFieldBoundary, useFormFieldButton } from './FormFieldContext';
import type { ITeam } from '@alga-psa/types';
import TeamAvatar from './TeamAvatar';
import { useTranslation } from '../lib/i18n/client';
import { truncateTeamDescription } from '../lib/utils';

/** The user fields the picker reads; a full `IUser` satisfies it, and so does a narrow picker DTO. */
export type MultiUserAndTeamPickerUser = Pick<IUser, 'user_id' | 'first_name' | 'last_name' | 'tenant' | 'user_type' | 'is_inactive'>;

/**
 * A caller-supplied pseudo-option pinned above the user list (next to "Unassigned"). Its `value` lives in
 * the picker's `values` alongside user ids; the picker attaches no meaning to it.
 */
export interface MultiUserAndTeamPickerPinnedOption {
  value: string;
  label: string;
  icon?: React.ReactNode;
}

export type GetTeamAvatarUrlsBatch = (teamIds: string[], tenant: string) => Promise<Map<string, string | null>>;

interface MultiUserAndTeamPickerProps {
  id?: string;
  label?: string;
  values: string[];
  onValuesChange: (values: string[]) => void;
  size?: 'sm' | 'lg';
  users: MultiUserAndTeamPickerUser[];
  getUserAvatarUrlsBatch?: GetUserAvatarUrlsBatch;
  getTeamAvatarUrlsBatch?: GetTeamAvatarUrlsBatch;
  loading?: boolean;
  error?: string | null;
  disabled?: boolean;
  placeholder?: string;
  // Filter mode props
  filterMode?: boolean;
  includeUnassigned?: boolean;
  onUnassignedChange?: (value: boolean) => void;
  /** Pseudo-options pinned with "Unassigned" (filter mode). Their values are kept in `values`, never filtered by search or cleaned as stale. */
  pinnedOptions?: MultiUserAndTeamPickerPinnedOption[];
  /**
   * Show a type-ahead filter at the top of the list. Defaults to on for lists longer than a
   * screenful, so long lists are never scroll-only.
   */
  showSearch?: boolean;
  compactDisplay?: boolean;
  teams?: ITeam[];
  teamValues?: string[];
  onTeamValuesChange?: (values: string[]) => void;
  teamSectionLabel?: string;
  // Click handler for viewing user details (e.g., opening schedule drawer)
  onUserClick?: (userId: string) => void;
  /** Tooltip/accessible label for the user chip click target (e.g. "View schedule"). */
  userClickLabel?: string;
}


/** Lists longer than this get a type-ahead filter unless the caller turns it off. */
const AUTO_SEARCH_MIN_OPTIONS = 8;
const MultiUserAndTeamPicker = ({
  id,
  label,
  values = [],
  onValuesChange,
  size = 'sm',
  users,
  getUserAvatarUrlsBatch,
  getTeamAvatarUrlsBatch,
  loading = false,
  error = null,
  disabled = false,
  placeholder: placeholderProp,
  filterMode = false,
  includeUnassigned = false,
  onUnassignedChange,
  pinnedOptions,
  showSearch: showSearchProp,
  compactDisplay = false,
  teams = [],
  teamValues = [],
  onTeamValuesChange,
  teamSectionLabel: teamSectionLabelProp,
  onUserClick,
  userClickLabel,
  'data-automation-id': dataAutomationId
}: MultiUserAndTeamPickerProps & AutomationProps) => {
  const { t } = useTranslation('common');
  const triggerId = id || 'multi-user-picker';
  const field = useFormFieldButton(triggerId);
  const placeholder = placeholderProp ?? t('pickers.selectUsers', { defaultValue: 'Select users...' });
  const teamSectionLabel = teamSectionLabelProp ?? t('pickers.teams', { defaultValue: 'Teams' });
  const unnamedUser = t('pickers.unnamedUser', { defaultValue: 'Unnamed user' });
  const unnamedTeam = t('pickers.unnamedTeam', { defaultValue: 'Unnamed team' });
  const unknownLead = t('pickers.unknownLead', { defaultValue: 'Unknown lead' });
  const [isOpen, setIsOpen] = useState(false);
  const showSearch = showSearchProp ?? (users?.length ?? 0) + (teams?.length ?? 0) > AUTO_SEARCH_MIN_OPTIONS;
  const [searchQuery, setSearchQuery] = useState('');
  const [avatarUrls, setAvatarUrls] = useState<Record<string, string | null>>({});
  const [teamAvatarUrls, setTeamAvatarUrls] = useState<Record<string, string | null>>({});
  const [dropdownPosition, setDropdownPosition] = useState<'bottom' | 'top'>('bottom');
  const [dropdownCoords, setDropdownCoords] = useState<{ top: number; left: number; width: number }>({ top: 0, left: 0, width: 250 });
  const fetchedUserIdsRef = useRef<Set<string>>(new Set());
  const fetchedTeamIdsRef = useRef<Set<string>>(new Set());
  const containerRef = useRef<HTMLDivElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  // Ref to track which values we've already cleaned to prevent infinite loops
  const lastCleanedValuesRef = useRef<string | null>(null);
  const lastCleanedTeamValuesRef = useRef<string | null>(null);

  // Filter for internal users only and exclude inactive users
  const internalUsers = users.filter(user => user.user_type === 'internal' && !user.is_inactive);

  // Get valid internal user IDs for filtering stale values
  const internalUserIds = new Set(internalUsers.map(u => u.user_id));

  // Filter out stale/invalid values that don't match any internal user
  // This handles cases where values contain IDs of inactive/external users from URL or saved state
  const pinnedOptionList = filterMode ? (pinnedOptions ?? []) : [];
  const pinnedValues = new Set(pinnedOptionList.map(option => option.value));
  const validValues = values.filter(id => internalUserIds.has(id) || pinnedValues.has(id));
  const teamIds = new Set(teams.map(team => team.team_id));
  const validTeamValues = teamValues.filter(id => teamIds.has(id));

  useEffect(() => {
    if (!getTeamAvatarUrlsBatch || teams.length === 0) return;

    const tenant = teams[0]?.tenant;
    if (!tenant) return;

    // Selected teams render in the collapsed trigger, so fetch those eagerly;
    // the full list only once the dropdown opens.
    const wantedTeams = isOpen ? teams : teams.filter((team) => validTeamValues.includes(team.team_id));
    const teamIdsToFetch = wantedTeams
      .map((team) => team.team_id)
      .filter((teamId) => !fetchedTeamIdsRef.current.has(teamId));

    if (teamIdsToFetch.length === 0) return;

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

    fetchTeamAvatars();
  }, [isOpen, teams, getTeamAvatarUrlsBatch, validTeamValues]);

  // If values contained stale IDs, notify parent to clean them up
  // Use a ref to prevent infinite loops - only clean once per unique values array
  useEffect(() => {
    // Only run in filter mode
    if (!filterMode) return;

    // Skip if no values or no users loaded yet
    if (values.length === 0 || internalUsers.length === 0) return;

    // Skip if all values are already valid
    if (validValues.length === values.length) return;

    // Create a stable key for current values to detect if we've already cleaned this set
    const valuesKey = values.slice().sort().join(',');

    // Skip if we've already processed this exact set of values
    if (lastCleanedValuesRef.current === valuesKey) return;

    // Mark these values as cleaned and notify parent
    lastCleanedValuesRef.current = valuesKey;
    onValuesChange(validValues);
  }, [filterMode, values, validValues, internalUsers.length, onValuesChange]);

  useEffect(() => {
    if (!filterMode) return;
    if (!onTeamValuesChange) return;
    if (teamValues.length === 0 || teams.length === 0) return;
    if (validTeamValues.length === teamValues.length) return;

    const valuesKey = teamValues.slice().sort().join(',');
    if (lastCleanedTeamValuesRef.current === valuesKey) return;

    lastCleanedTeamValuesRef.current = valuesKey;
    onTeamValuesChange(validTeamValues);
  }, [filterMode, teamValues, validTeamValues, teams.length, onTeamValuesChange]);

  // Apply search filter
  const filteredUsers = internalUsers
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

  const selectedUsers = internalUsers.filter(user => validValues.includes(user.user_id));
  const selectedPinned = pinnedOptionList.filter(option => values.includes(option.value));
  const filteredTeams = teams
    .filter(team => {
      if (!searchQuery) return true;
      const needle = searchQuery.toLowerCase();
      const leadName = getTeamLeadName(team, unknownLead).toLowerCase();
      return `${team.team_name || ''}`.toLowerCase().includes(needle)
        || leadName.includes(needle)
        || (team.description || '').toLowerCase().includes(needle);
    })
    .sort((a, b) => (a.team_name || '').localeCompare(b.team_name || ''));
  const selectedTeams = teams.filter(team => validTeamValues.includes(team.team_id));

  // Fetch avatar URLs
  useEffect(() => {
    if (!users.length) return;
    if (!getUserAvatarUrlsBatch) return;

    const tenant = users[0]?.tenant;
    if (!tenant) return;

    const fetchAvatarUrls = async () => {
      const userIds = new Set<string>();
      selectedUsers.forEach(user => userIds.add(user.user_id));

      if (isOpen) {
        filteredUsers.slice(0, 20).forEach(user => userIds.add(user.user_id));
      }

      const userIdsToFetch = Array.from(userIds).filter(
        userId => !fetchedUserIdsRef.current.has(userId) && avatarUrls[userId] === undefined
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
      } catch (err) {
        console.error('Error fetching avatar URLs:', err);
      }
    };

    void fetchAvatarUrls();
  }, [selectedUsers, isOpen, filteredUsers, users, getUserAvatarUrlsBatch]);

  // Handle click outside
  useEffect(() => {
    if (!isOpen) return;

    const handleClickOutside = (event: MouseEvent) => {
      const target = event.target as Node;
      const isInsideDropdown = dropdownRef.current?.contains(target);
      const isInsideButton = buttonRef.current?.contains(target);

      if (!isInsideDropdown && !isInsideButton) {
        setIsOpen(false);
        setSearchQuery(''); // Clear search when clicking outside
      }
    };

    document.addEventListener('mousedown', handleClickOutside, true);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside, true);
    };
  }, [isOpen]);

  // Focus search input when dropdown opens
  useEffect(() => {
    if (isOpen && showSearch && searchInputRef.current) {
      setTimeout(() => {
        searchInputRef.current?.focus();
      }, 10);
    }
  }, [isOpen, showSearch]);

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
      setSearchQuery('');
    };

    window.addEventListener('keydown', handleEscape, true);
    return () => window.removeEventListener('keydown', handleEscape, true);
  }, [isOpen]);

  // Update dropdown position
  const updateDropdownPosition = useCallback(() => {
    if (!buttonRef.current) return;

    const buttonRect = buttonRef.current.getBoundingClientRect();
    const viewportHeight = window.innerHeight;
    const spaceBelow = viewportHeight - buttonRect.bottom;
    const spaceAbove = buttonRect.top;
    const estimatedDropdownHeight = 350;
    const dropdownWidth = Math.max(buttonRect.width, 250);

    if (spaceBelow < estimatedDropdownHeight && spaceAbove > spaceBelow) {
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
  }, []);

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
      const willOpen = !isOpen;
      setIsOpen(willOpen);
      // Clear search when opening or closing
      setSearchQuery('');
    }
  };

  const handleUserToggle = (userId: string) => {
    if (values.includes(userId)) {
      onValuesChange(values.filter(id => id !== userId));
    } else {
      onValuesChange([...values, userId]);
    }
  };

  const removeUser = (userId: string, e?: React.MouseEvent) => {
    e?.stopPropagation();
    onValuesChange(values.filter(id => id !== userId));
  };

  const handleUnassignedToggle = () => {
    onUnassignedChange?.(!includeUnassigned);
  };

  const handleClearAll = () => {
    onValuesChange([]);
    onUnassignedChange?.(false);
    onTeamValuesChange?.([]);
  };

  // Render trigger content
  const renderTriggerContent = () => {
    const hasSelection = selectedPinned.length > 0 || selectedUsers.length > 0 || includeUnassigned || selectedTeams.length > 0;

    if (!hasSelection) {
      return <span className="text-gray-500">{loading ? t('pickers.loadingUsers', { defaultValue: 'Loading users...' }) : placeholder}</span>;
    }

    // Compact display mode (for filters)
    if (compactDisplay) {
      if (selectedPinned.length === 1 && selectedUsers.length === 0 && selectedTeams.length === 0 && !includeUnassigned) {
        const option = selectedPinned[0];
        return (
          <div className="flex items-center gap-2">
            {option.icon && <span className="flex items-center text-[rgb(var(--color-text-500))]">{option.icon}</span>}
            <span className="truncate max-w-[120px]">{option.label}</span>
          </div>
        );
      }

      if (selectedPinned.length === 0 && selectedUsers.length === 0 && selectedTeams.length === 0 && includeUnassigned) {
        return (
          <div className="flex items-center gap-2">
            <UserMinus className="w-4 h-4 text-gray-500" />
            <span>{t('pickers.unassigned', { defaultValue: 'Unassigned' })}</span>
          </div>
        );
      }

      if (selectedPinned.length === 0 && selectedUsers.length === 1 && selectedTeams.length === 0 && !includeUnassigned) {
        const user = selectedUsers[0];
        return (
          <div className="flex items-center gap-2">
            <UserAvatar
              userId={user.user_id}
              userName={`${user.first_name || ''} ${user.last_name || ''}`.trim()}
              avatarUrl={avatarUrls[user.user_id] || null}
              size="xs"
            />
            <span className="truncate max-w-[120px]">
              {`${user.first_name || ''} ${user.last_name || ''}`.trim() || unnamedUser}
            </span>
          </div>
        );
      }

      if (selectedPinned.length === 0 && selectedUsers.length === 0 && selectedTeams.length === 1 && !includeUnassigned) {
        const team = selectedTeams[0];
        return (
          <div className="flex items-center gap-2">
            <TeamAvatar
              teamId={team.team_id}
              teamName={team.team_name || unnamedTeam}
              avatarUrl={teamAvatarUrls[team.team_id] ?? null}
              size="xs"
            />
            <span className="truncate max-w-[120px]">
              {team.team_name || unnamedTeam}
            </span>
          </div>
        );
      }

      // Multiple selections - compact
      // First-item rule: a pinned option ranks before users, users before teams, teams before Unassigned.
      const firstPinned = selectedPinned[0];
      const firstUser = firstPinned ? undefined : selectedUsers[0];
      const firstTeam = firstPinned || firstUser ? undefined : selectedTeams[0];
      const totalSelected = selectedPinned.length + selectedUsers.length + selectedTeams.length + (includeUnassigned ? 1 : 0);
      const additionalCount = totalSelected > 0 ? totalSelected - 1 : 0;

      return (
        <div className="flex items-center gap-2">
          {firstPinned ? (
            firstPinned.icon ? <span className="flex items-center text-[rgb(var(--color-text-500))]">{firstPinned.icon}</span> : null
          ) : firstUser ? (
            <UserAvatar
              userId={firstUser.user_id}
              userName={`${firstUser.first_name || ''} ${firstUser.last_name || ''}`.trim()}
              avatarUrl={avatarUrls[firstUser.user_id] || null}
              size="xs"
            />
          ) : firstTeam ? (
            <TeamAvatar
              teamId={firstTeam.team_id}
              teamName={firstTeam.team_name || t('pickers.team', { defaultValue: 'Team' })}
              avatarUrl={teamAvatarUrls[firstTeam.team_id] ?? null}
              size="xs"
            />
          ) : (
            <UserMinus className="w-4 h-4 text-gray-500" />
          )}
          <span className="truncate text-sm">
            {firstPinned
              ? firstPinned.label
              : firstUser
              ? `${firstUser.first_name || ''} ${firstUser.last_name || ''}`.trim().split(' ')[0]
              : firstTeam
                ? (firstTeam.team_name || t('pickers.team', { defaultValue: 'Team' }))
                : t('pickers.unassigned', { defaultValue: 'Unassigned' })}
            {additionalCount > 0 && ` +${additionalCount}`}
          </span>
        </div>
      );
    }

    // Standard pills display - allow wrapping, button expands to fit
    return (
      <div className="flex items-center gap-2 flex-wrap flex-1">
        {selectedPinned.map((option): React.JSX.Element => (
          <div
            key={`pinned-${option.value}`}
            className="flex items-center gap-1 bg-[rgb(var(--color-border-200))] rounded-full pl-2 pr-2 py-1"
          >
            {option.icon && <span className="flex items-center text-[rgb(var(--color-text-500))] [&>svg]:w-3 [&>svg]:h-3">{option.icon}</span>}
            <span className="text-sm">{option.label}</span>
            <div
              role="button"
              tabIndex={0}
              aria-label={option.label}
              onClick={(e) => removeUser(option.value, e)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.stopPropagation();
                  e.preventDefault();
                  removeUser(option.value);
                }
              }}
              className="ml-1 p-0.5 hover:bg-[rgb(var(--color-border-300))] rounded-full cursor-pointer"
            >
              <X className="w-3 h-3" />
            </div>
          </div>
        ))}
        {includeUnassigned && (
          <div className="flex items-center gap-1 bg-[rgb(var(--color-border-200))] rounded-full pl-2 pr-2 py-1">
            <UserMinus className="w-3 h-3 text-gray-500" />
            <span className="text-sm">{t('pickers.unassigned', { defaultValue: 'Unassigned' })}</span>
            <div
              role="button"
              tabIndex={0}
              onClick={(e) => {
                e.stopPropagation();
                onUnassignedChange?.(false);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.stopPropagation();
                  e.preventDefault();
                  onUnassignedChange?.(false);
                }
              }}
              className="ml-1 p-0.5 hover:bg-[rgb(var(--color-border-300))] rounded-full cursor-pointer"
            >
              <X className="w-3 h-3" />
            </div>
          </div>
        )}
        {selectedUsers.map((user): React.JSX.Element => (
          <div
            key={user.user_id}
            className="flex items-center gap-1 bg-[rgb(var(--color-border-200))] rounded-full pl-1 pr-2 py-1"
          >
            <div
              className={`flex items-center gap-1 ${onUserClick ? 'cursor-pointer hover:opacity-80' : ''}`}
              role={onUserClick ? 'button' : undefined}
              tabIndex={onUserClick ? 0 : undefined}
              title={onUserClick ? userClickLabel : undefined}
              aria-label={onUserClick && userClickLabel ? `${userClickLabel}: ${`${user.first_name || ''} ${user.last_name || ''}`.trim()}` : undefined}
              onClick={(e) => {
                if (onUserClick) {
                  e.stopPropagation();
                  onUserClick(user.user_id);
                }
              }}
              onKeyDown={(e) => {
                if (onUserClick && (e.key === 'Enter' || e.key === ' ')) {
                  e.preventDefault();
                  e.stopPropagation();
                  onUserClick(user.user_id);
                }
              }}
            >
              <UserAvatar
                userId={user.user_id}
                userName={`${user.first_name || ''} ${user.last_name || ''}`.trim()}
                avatarUrl={avatarUrls[user.user_id] || null}
                size="xs"
              />
              <span>{`${user.first_name || ''} ${user.last_name || ''}`.trim() || unnamedUser}</span>
            </div>
            <div
              role="button"
              tabIndex={0}
              onClick={(e) => removeUser(user.user_id, e)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.stopPropagation();
                  e.preventDefault();
                  removeUser(user.user_id);
                }
              }}
              className="ml-1 p-1 hover:bg-[rgb(var(--color-border-300))] rounded-full cursor-pointer"
            >
              <X className="w-3 h-3" />
            </div>
          </div>
        ))}
        {selectedTeams.map((team): React.JSX.Element => (
          <div
            key={team.team_id}
            className="flex items-center gap-1 bg-[rgb(var(--color-border-200))] rounded-full pl-1 pr-2 py-1"
          >
            <div className="flex items-center gap-1">
              <TeamAvatar
                teamId={team.team_id}
                teamName={team.team_name || unnamedTeam}
                avatarUrl={teamAvatarUrls[team.team_id] ?? null}
                size="xs"
              />
              <span>{team.team_name || unnamedTeam}</span>
            </div>
            <div
              role="button"
              tabIndex={0}
              onClick={(e) => {
                e.stopPropagation();
                onTeamValuesChange?.(teamValues.filter(id => id !== team.team_id));
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.stopPropagation();
                  e.preventDefault();
                  onTeamValuesChange?.(teamValues.filter(id => id !== team.team_id));
                }
              }}
              className="ml-1 p-1 hover:bg-[rgb(var(--color-border-300))] rounded-full cursor-pointer"
            >
              <X className="w-3 h-3" />
            </div>
          </div>
        ))}
      </div>
    );
  };

  const dropdownContent = (
    // Portaled to document.body, so inside a modal dialog this sits outside that
    // dialog's focus scope and its trap would steal every keystroke from the
    // search box. A nested trapped scope pauses the dialog's, as ClientPicker does.
    <FocusScope
      asChild
      loop
      trapped
      onMountAutoFocus={(event) => event.preventDefault()}
      onUnmountAutoFocus={(event) => {
        event.preventDefault();
        if (!document.activeElement || document.activeElement === document.body) {
          buttonRef.current?.focus();
        }
      }}
    >
    <div
      ref={dropdownRef}
      className="fixed z-50 pointer-events-auto"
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
        {/* Search Input */}
        {showSearch && (
          <div className="p-2 border-b border-[rgb(var(--color-border-200))]">
            <div className="relative">
              <Input
                id={id ? `${id}-search` : undefined}
                ref={searchInputRef}
                type="text"
                placeholder={t('pickers.searchUsers', { defaultValue: 'Search users...' })}
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="w-full px-3 py-2 pl-9 text-sm border border-[rgb(var(--color-border-200))] rounded-md focus:outline-none focus:ring-2 focus:ring-[rgb(var(--color-primary-500))] focus:border-transparent"
                autoComplete="off"
              />
              <Search className="absolute left-2 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" />
            </div>
          </div>
        )}

        {/* Pinned pseudo-options (filter mode only); deliberately not filtered by the search box */}
        {pinnedOptionList.map((option): React.JSX.Element => {
          const isSelected = values.includes(option.value);
          return (
            <div
              key={`pinned-${option.value}`}
              className="px-3 py-1.5 border-b border-[rgb(var(--color-border-200))] flex items-center gap-2 cursor-pointer hover:bg-[rgb(var(--color-primary-500)/0.08)]"
              onClick={() => handleUserToggle(option.value)}
            >
              <div onClick={(e) => e.stopPropagation()}>
                <Checkbox
                  id={`${id ?? 'picker'}-pinned-${option.value}`}
                  checked={isSelected}
                  onChange={() => handleUserToggle(option.value)}
                />
              </div>
              {option.icon && <span className="flex items-center text-[rgb(var(--color-text-400))] [&>svg]:w-4 [&>svg]:h-4">{option.icon}</span>}
              <span className="text-sm">{option.label}</span>
            </div>
          );
        })}

        {/* Unassigned option (filter mode only) */}
        {filterMode && (
          <div
            className="px-3 py-1.5 border-b border-[rgb(var(--color-border-200))] flex items-center gap-2 cursor-pointer hover:bg-[rgb(var(--color-primary-500)/0.08)]"
            onClick={handleUnassignedToggle}
          >
            <Checkbox
              id="unassigned-checkbox"
              checked={includeUnassigned}
              onChange={handleUnassignedToggle}
            />
            <UserMinus className="w-4 h-4 text-gray-400" />
            <span className="text-sm">{t('pickers.unassigned', { defaultValue: 'Unassigned' })}</span>
          </div>
        )}

        {/* User + Team List */}
        <div
          className="overflow-y-auto p-1 pointer-events-auto"
          style={{
            maxHeight: '320px',
            overscrollBehavior: 'contain',
            scrollbarWidth: 'thin',
            scrollbarColor: '#d1d5db #f3f4f6'
          }}
          onWheel={(e) => {
            // Ensure scroll works in modal dialogs by stopping propagation
            const target = e.currentTarget;
            const { scrollTop, scrollHeight, clientHeight } = target;
            const isScrollingUp = e.deltaY < 0;
            const isScrollingDown = e.deltaY > 0;
            const isAtTop = scrollTop === 0;
            const isAtBottom = scrollTop + clientHeight >= scrollHeight - 1;

            // Only stop propagation if we can scroll in that direction
            if ((isScrollingUp && !isAtTop) || (isScrollingDown && !isAtBottom)) {
              e.stopPropagation();
            } else if (isAtTop && isScrollingUp) {
              e.preventDefault();
              e.stopPropagation();
            } else if (isAtBottom && isScrollingDown) {
              e.preventDefault();
              e.stopPropagation();
            }
          }}
        >
          {loading ? (
            <div className="px-3 py-2 text-sm text-gray-500">{t('pickers.loadingUsers', { defaultValue: 'Loading users...' })}</div>
          ) : error ? (
            <div className="px-3 py-2 text-sm text-red-500">{t('pickers.errorLoadingUsers', { defaultValue: 'Error loading users' })}</div>
          ) : (
            <>
              {filteredUsers.length === 0 && filteredTeams.length === 0 ? (
                <div className="px-3 py-2 text-sm text-gray-500">
                  {searchQuery
                    ? t('form.noResults', { defaultValue: 'No results found' })
                    : t('pickers.noUsersAvailable', { defaultValue: 'No users available' })}
                </div>
              ) : (
                <>
                  {filteredUsers.map((user): React.JSX.Element => {
                    const isSelected = values.includes(user.user_id);
                    const userName = `${user.first_name || ''} ${user.last_name || ''}`.trim() || unnamedUser;

                    return (
                      <div
                        key={user.user_id}
                        className={`
                          relative flex items-center px-3 py-1.5 text-sm rounded cursor-pointer
                          hover:bg-[rgb(var(--color-primary-500)/0.08)] ${isSelected ? 'bg-[rgb(var(--color-table-selected))]' : ''}
                        `}
                        onClick={() => handleUserToggle(user.user_id)}
                      >
                        <div onClick={(e) => e.stopPropagation()}>
                          <Checkbox
                            id={`user-${user.user_id}`}
                            checked={isSelected}
                            onChange={() => handleUserToggle(user.user_id)}
                            className="mr-2"
                          />
                        </div>
                        <UserAvatar
                          userId={user.user_id}
                          userName={userName}
                          avatarUrl={avatarUrls[user.user_id] || null}
                          size="xs"
                        />
                        <span className="ml-2">{userName}</span>
                      </div>
                    );
                  })}
                  {filteredTeams.length > 0 && (
                    <div className="px-3 pt-3 pb-1 text-xs uppercase text-gray-500 tracking-wide">
                      {teamSectionLabel}
                    </div>
                  )}
                  {filteredTeams.map((team): React.JSX.Element => {
                    const isSelected = teamValues.includes(team.team_id);
                    const leadName = getTeamLeadName(team, unknownLead);
                    const memberCount = team.members?.length ?? 0;
                    return (
                      <div
                        key={team.team_id}
                        className={`
                          relative flex items-center px-3 py-1.5 text-sm rounded cursor-pointer
                          hover:bg-[rgb(var(--color-primary-500)/0.08)] ${isSelected ? 'bg-[rgb(var(--color-table-selected))]' : ''}
                        `}
                        onClick={() => onTeamValuesChange?.(isSelected ? teamValues.filter(id => id !== team.team_id) : [...teamValues, team.team_id])}
                      >
                        <div onClick={(e) => e.stopPropagation()}>
                          <Checkbox
                            id={`team-${team.team_id}`}
                            checked={isSelected}
                            onChange={() => onTeamValuesChange?.(isSelected ? teamValues.filter(id => id !== team.team_id) : [...teamValues, team.team_id])}
                            className="mr-2"
                          />
                        </div>
                        <TeamAvatar
                          teamId={team.team_id}
                          teamName={team.team_name || unnamedTeam}
                          avatarUrl={teamAvatarUrls[team.team_id] ?? null}
                          size="sm"
                        />
                        <div className="ml-2 flex flex-col flex-1 min-w-0">
                          <span>{team.team_name || unnamedTeam}</span>
                          <span className="text-xs text-gray-500">{t('pickers.teamMembersAndLead', { count: memberCount, lead: leadName, defaultValue: '{{count}} members · Lead: {{lead}}' })}</span>
                          {team.description && (
                            <span className="text-xs text-gray-500 truncate" title={team.description}>
                              {truncateTeamDescription(team.description)}
                            </span>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </>
              )}
            </>
          )}
        </div>

        {/* Clear all button */}
        {(values.length > 0 || includeUnassigned || teamValues.length > 0) && (
          <div className="border-t border-[rgb(var(--color-border-200))] p-2">
            <Button
              id={`${id || 'multi-user-picker'}-clear-all`}
              variant="ghost"
              onClick={handleClearAll}
              className="w-full text-sm text-gray-600 hover:text-gray-900 py-1"
            >
              {t('pickers.clearAll', { defaultValue: 'Clear all' })}
            </Button>
          </div>
        )}
      </div>
    </div>
    </FocusScope>
  );

  return (
    <div className="relative" ref={containerRef}>
      {label && !field.inField && <h5 className="font-bold mb-1">{label}</h5>}

      <Button
        ref={buttonRef}
        id={triggerId}
        {...field.aria}
        data-automation-id={dataAutomationId}
        type="button"
        variant="outline"
        onClick={toggleDropdown}
        disabled={disabled}
        className={`inline-flex items-center justify-between h-auto min-h-control w-full py-[3px] ${compactDisplay ? 'min-w-[150px]' : ''}`}
      >
        {renderTriggerContent()}
        <ChevronDown className="w-4 h-4 text-gray-500 ml-2 flex-shrink-0" />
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

export default MultiUserAndTeamPicker;
