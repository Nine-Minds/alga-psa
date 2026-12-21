'use client';

import { assignableAgentsOf } from '../../lib/assignableAgents';
import { ticketCreatorName } from './ticketCreatorName';
import React, { useState, useEffect, useRef } from 'react';
import { fromZonedTime } from 'date-fns-tz';
import { useTicketDataSource } from './TicketDataSourceContext';
import { ITicket, ITimeSheet, ITimePeriod, ITimePeriodView, ITimeEntry, IAgentSchedule, IClient, IClientLocation, IContact, IContactGroup } from '@alga-psa/types';
import { IUserWithRoles, ITeam } from '@alga-psa/types';
import { ITicketResource } from '@alga-psa/types';
import { ITag } from '@alga-psa/types';
import { TagManager } from '@alga-psa/tags/components';
import { Button } from '@alga-psa/ui/components/Button';
import Spinner from '@alga-psa/ui/components/Spinner';
import { resolveTicketCallPhoneWithSource } from './bento/ticketCallPhone';
import { CallLink } from '@alga-psa/ui/components/CallLink';
import CustomSelect from '@alga-psa/ui/components/CustomSelect';
import { BillingProfilePicker } from '@alga-psa/ui/components/BillingProfilePicker';
import { Clock, Edit2, UserPlus, X, Calendar as CalendarIcon, Building, Users, CalendarCheck } from 'lucide-react';
import { ContentCard } from '@alga-psa/ui/components';
import { formatMinutesAsHoursAndMinutes } from '@alga-psa/core';
import MultiUserAndTeamPicker from '@alga-psa/ui/components/MultiUserAndTeamPicker';
import UserAvatar from '@alga-psa/ui/components/UserAvatar';
import TeamAvatar from '@alga-psa/ui/components/TeamAvatar';
import { ClientPicker } from '@alga-psa/ui/components/ClientPicker';
import { ContactPicker } from '@alga-psa/ui/components/ContactPicker';
import { toast } from 'react-hot-toast';
import { withDataAutomationId } from '@alga-psa/ui/ui-reflection/withDataAutomationId';
import ClientAvatar from '@alga-psa/ui/components/ClientAvatar';
import ContactAvatar from '@alga-psa/ui/components/ContactAvatar';
import { ContactGroupTicketInfo } from './ContactGroupTicketInfo';
import EntityChip from '@alga-psa/ui/components/EntityChip';
import type { PartyDisplayTags } from '../../lib/partyDisplayTags';
import { getUserTimeZone } from '@alga-psa/core';
import { formatTicketDateTime } from '../../lib/ticketDateTimeFormat';
import { formatTicketLocationDisplay } from '../../lib/formatTicketLocation';
import { contactLocationSuggestion, requesterLocationLine } from '../../lib/requesterLocation';
import type { AddTicketWatcherInput } from '@shared/services/tickets/ticketWatcherService';
import TicketMaterialsCard from './TicketMaterialsCard';
import TicketFixedFeeServicesCard from './TicketFixedFeeServicesCard';
import TicketWatchListCard from './TicketWatchListCard';
import TicketTimeEntries from './TicketTimeEntries';
import { TicketStopwatchControls } from './TicketStopwatchControls';
import { useRegisterUnsavedChanges } from '@alga-psa/ui/context';
import { useDrawer } from '@alga-psa/ui';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { useQuickAddClient } from '@alga-psa/ui/context';
import { isBoardLiveTicketTimerEnabled } from '../../lib/boardLiveTicketTimer';
import { useTranslation, useFormatters } from '@alga-psa/ui/lib/i18n/client';
import { useContactCreatePermission } from '../../hooks/useContactCreatePermission';
import { FieldConflictBanner } from '@alga-psa/ui/presence/FieldConflictBanner';
import type { TicketLiveConflictState } from './ticketLiveFields';
import { getErrorMessage, isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';

const isReturnedActionError = (value: unknown): value is { readonly actionError: string } | { readonly permissionError: string } =>
  isActionMessageError(value) || isActionPermissionError(value);

interface TicketPropertiesProps {
  /** Server-resolved `contact:create`; absent/null falls back to a client check. */
  canCreateContact?: boolean | null;
  id?: string;
  ticket: ITicket;
  client: any;
  contactInfo: any;
  displayTags?: PartyDisplayTags;
  createdByUser: any;
  board: any;
  isLiveTicketTimerEnabled?: boolean;
  timeDescription: string;
  team: ITeam | null;
  teams?: ITeam[];
  additionalAgents: ITicketResource[];
  availableAgents: IUserWithRoles[];
  currentTimeSheet: ITimeSheet | null;
  currentTimePeriod: ITimePeriodView | null;
  userId: string;
  tenant: string;
  contacts: any[];
  contactGroups?: IContactGroup[];
  locations?: IClientLocation[];
  clientFilterState: 'all' | 'active' | 'inactive';
  clientTypeFilter: 'all' | 'company' | 'individual';
  onTimeDescriptionChange: (value: string) => void;
  /** Called after a stopwatch Stop saved its time entry, so the time list refreshes. */
  onTimeEntryLogged?: () => void;
  onAddTimeEntry: () => void;
  /** True while the time-entry launch chain is in flight; disables the button. */
  isLaunchingTimeEntry?: boolean;
  onClientClick: () => void;
  onContactClick: () => void;
  onContactGroupClick?: (groupId: string) => void;
  onAgentClick: (userId: string) => void;
  onAddAgent: (userId: string) => Promise<void>;
  onRemoveAgent: (assignmentId: string) => Promise<void>;
  onChangeContact: (contactId: string | null) => void;
  onChangeContactGroup?: (groupId: string | null) => Promise<void> | void;
  onChangeClient: (clientId: string) => void;
  onChangeLocation?: (locationId: string | null) => void;
  /**
   * Saves the ticket's billing profile. Rendered only when the client holds
   * more than one profile (decision D6) and never required (decision D3).
   */
  onChangeBillingProfile?: (billingProfileId: string | null) => void;
  onClientFilterStateChange: (state: 'all' | 'active' | 'inactive') => void;
  onClientTypeFilterChange: (type: 'all' | 'company' | 'individual') => void;
  tags?: ITag[];
  allTagTexts?: string[];
  onTagsChange?: (tags: ITag[]) => void;
  onItilFieldChange?: (field: string, value: any) => void;
  onAddWatchers?: (inputs: AddTicketWatcherInput[]) => Promise<boolean>;
  onSetWatcherActive?: (email: string, active: boolean) => Promise<boolean>;
  onRemoveWatcher?: (email: string) => Promise<boolean>;
  watchListSaving?: boolean;
  allContactsForWatchList?: IContact[];
  allContactsForWatchListLoading?: boolean;
  onLoadAllContactsForWatchList?: () => Promise<void>;
  surveySummaryCard?: React.ReactNode;
  /** Effort by organization on a seat arrangement's ticket (S28); built for this viewer by the server. */
  seatEffortCard?: React.ReactNode;
  onRemoveTeamAssignment?: (mode: 'remove_all' | 'keep_all' | 'selective', keepUserIds?: string[]) => Promise<void>;
  onAssignTeam?: (teamId: string) => Promise<void>;
  timeEntriesRefreshKey?: number;
  onEditTimeEntry?: (entry: { entry_id: string }) => void;
  onDeleteTimeEntry?: (entry: { entry_id: string; user_name: string | null }) => void;
  onOpenSourceComment?: (commentId: string) => void;
  hideTimeEntry?: boolean;
  /** Rendered next to the time summary: inside the Time Entry card, or in its own Time card when the native time panel is hidden (for example an effort split). */
  timeSummarySlot?: React.ReactNode;
  hideMaterials?: boolean;
  onLiveDirtyFieldsChange?: (fields: string[]) => void;
  liveHighlightedFields?: string[];
  liveFrozenFields?: string[];
  liveFieldConflicts?: Partial<Record<string, TicketLiveConflictState>>;
  onKeepLiveConflict?: (field: string) => void;
  onTakeLiveConflict?: (field: string) => void;
  liveEditingUsers?: Partial<Record<string, string[]>>;
  onLiveEditingFieldChange?: (field: string | null) => void;
  disableAgentSchedule?: boolean;
}

// The picker takes its loader as a prop so the invisibility rule has one
// implementation shared across ticket, project, contract, and location
// surfaces that live in packages which must not depend on one another.

// Shared with the grid layout's Location row so both views read alike.
const formatLocationDisplay = formatTicketLocationDisplay;

const TicketProperties: React.FC<TicketPropertiesProps> = ({
  canCreateContact: canCreateContactProp,
  id = 'ticket-properties',
  ticket,
  client,
  contactInfo,
  displayTags,
  createdByUser,
  board,
  isLiveTicketTimerEnabled,
  timeDescription,
  team,
  teams = [],
  additionalAgents,
  availableAgents,
  currentTimeSheet,
  currentTimePeriod,
  userId,
  tenant,
  contacts,
  contactGroups = [],
  locations = [],
  clientFilterState,
  clientTypeFilter,
  onTimeDescriptionChange,
  onTimeEntryLogged,
  onAddTimeEntry,
  isLaunchingTimeEntry = false,
  onClientClick,
  onContactClick,
  onContactGroupClick,
  onAgentClick,
  onAddAgent,
  onRemoveAgent,
  onChangeContact,
  onChangeContactGroup,
  onChangeClient,
  onChangeLocation,
  onChangeBillingProfile,
  onClientFilterStateChange,
  onClientTypeFilterChange,
  tags = [],
  allTagTexts = [],
  onTagsChange,
  onItilFieldChange,
  onAddWatchers,
  onSetWatcherActive,
  onRemoveWatcher,
  watchListSaving = false,
  allContactsForWatchList = [],
  allContactsForWatchListLoading = false,
  onLoadAllContactsForWatchList,
  surveySummaryCard,
  seatEffortCard,
  onRemoveTeamAssignment,
  onAssignTeam,
  timeEntriesRefreshKey = 0,
  onEditTimeEntry,
  onDeleteTimeEntry,
  onOpenSourceComment,
  hideTimeEntry = false,
  timeSummarySlot = null,
  hideMaterials = false,
  onLiveDirtyFieldsChange,
  liveHighlightedFields = [],
  liveFrozenFields = [],
  liveFieldConflicts = {},
  onKeepLiveConflict,
  onTakeLiveConflict,
  liveEditingUsers = {},
  onLiveEditingFieldChange,
  disableAgentSchedule = false,
}) => {
  const { openDrawer } = useDrawer();
  const { renderQuickAddContact } = useQuickAddClient();
  const { t } = useTranslation('features/tickets');
  const canCreateContact = useContactCreatePermission(canCreateContactProp);
  const dataSource = useTicketDataSource();
  const { getScheduledHoursForTicket, getTicketAppointmentRequests } = dataSource.ticket;
  const { getClientBillingProfiles, searchClientsForPicker } = dataSource.people;
  const { getTeamAvatarUrlsBatchAction, getContactAvatarUrlAction, getUserAvatarUrlsBatchAction } = dataSource.avatars;
  const { getUserContactId, getTicketingDisplaySettings } = dataSource.viewer;
  // These read 'en-US' outright, so they stayed American in every locale.
  const { formatDate, locale, dateFormat } = useFormatters();
  const liveTicketTimerEnabled = isLiveTicketTimerEnabled ?? isBoardLiveTicketTimerEnabled(board);
  const [showContactPicker, setShowContactPicker] = useState(false);
  const [showClientPicker, setShowClientPicker] = useState(false);
  const [showLocationPicker, setShowLocationPicker] = useState(false);
  const [isQuickAddContactOpen, setIsQuickAddContactOpen] = useState(false);

  // Ref to prevent race conditions when rapidly adding/removing agents
  const isProcessingAgentsRef = useRef(false);
  const [contactFilterState, setContactFilterState] = useState<'all' | 'active' | 'inactive'>('active');
  const [selectedContactId, setSelectedContactId] = useState<string | null>(null);
  const [selectedContactGroupId, setSelectedContactGroupId] = useState<string | null>(null);
  const ticketContactGroup = ticket.contact_group_id
    ? contactGroups.find((group) => group.group_id === ticket.contact_group_id) ?? null
    : null;
  const [pickerContacts, setPickerContacts] = useState<IContact[]>(contacts);
  const [selectedClientId, setSelectedClientId] = useState<string | null>(null);
  const [selectedLocationId, setSelectedLocationId] = useState<string | null>(null);
  const [agentSchedules, setAgentSchedules] = useState<IAgentSchedule[]>([]);
  const isAgentTeamEmpty = !ticket.assigned_to && additionalAgents.length === 0 && !ticket.assigned_team_id;
  const [primaryAgentAvatarUrl, setPrimaryAgentAvatarUrl] = useState<string | null>(null);
  const [additionalAgentAvatarUrls, setAdditionalAgentAvatarUrls] = useState<Record<string, string | null>>({});
  const [contactAvatarUrl, setContactAvatarUrl] = useState<string | null>(null);
  const [showWeekday, setShowWeekday] = useState<boolean>(false);
  const [appointmentRequests, setAppointmentRequests] = useState<any[]>([]);
  const [showAppointmentTooltip, setShowAppointmentTooltip] = useState(false);
  const [isRemoveTeamDialogOpen, setIsRemoveTeamDialogOpen] = useState(false);
  const highlightedFieldSet = React.useMemo(() => new Set(liveHighlightedFields), [liveHighlightedFields]);
  const frozenFieldSet = React.useMemo(() => new Set(liveFrozenFields), [liveFrozenFields]);
  const canEditContactGroup = Boolean(onChangeContactGroup && client?.client_id)
    && !frozenFieldSet.has('contact_group_id')
    && !liveFieldConflicts.contact_group_id;

  useEffect(() => {
    setPickerContacts(contacts);
  }, [contacts]);
  const [removeTeamMode, setRemoveTeamMode] = useState<'remove_all' | 'keep_all' | 'selective'>('remove_all');
  const [selectedTeamMemberIds, setSelectedTeamMemberIds] = useState<string[]>([]);
  const [teamAvatarUrl, setTeamAvatarUrl] = useState<string | null>(null);
  const [pendingSwitchTeamId, setPendingSwitchTeamId] = useState<string | null>(null);

  // Where the ticket's requester works, shown under their name.
  const requesterLocation = requesterLocationLine(contactInfo, t('bento.tiles.remote', 'Remote'));

  // Register unsaved changes for contact, client, and location pickers
  // Popup triggers if picker is open AND a different selection is made (but not yet saved)
  const hasUnsavedContactChanges = showContactPicker && selectedContactId !== null && selectedContactId !== (contactInfo?.contact_name_id ?? '');
  const hasUnsavedContactGroupChanges = showContactPicker && canEditContactGroup && selectedContactGroupId !== (ticket.contact_group_id ?? null);
  const hasUnsavedClientChanges = showClientPicker && selectedClientId !== null && selectedClientId !== ticket.client_id;
  const hasUnsavedLocationChanges = showLocationPicker && selectedLocationId !== null && selectedLocationId !== ticket.location_id;

  useRegisterUnsavedChanges(`ticket-properties-contact-${id}`, hasUnsavedContactChanges);
  useRegisterUnsavedChanges(`ticket-properties-contact-group-${id}`, hasUnsavedContactGroupChanges);
  useRegisterUnsavedChanges(`ticket-properties-client-${id}`, hasUnsavedClientChanges);
  useRegisterUnsavedChanges(`ticket-properties-location-${id}`, hasUnsavedLocationChanges);

  useEffect(() => {
    const dirtyFields: string[] = [];

    if (hasUnsavedContactChanges) {
      dirtyFields.push('contact_name_id');
    }
    if (hasUnsavedClientChanges) {
      dirtyFields.push('client_id');
    }
    if (hasUnsavedLocationChanges) {
      dirtyFields.push('location_id');
    }

    onLiveDirtyFieldsChange?.(dirtyFields);
  }, [hasUnsavedClientChanges, hasUnsavedContactChanges, hasUnsavedLocationChanges, onLiveDirtyFieldsChange]);

  useEffect(() => {
    return () => {
      onLiveDirtyFieldsChange?.([]);
    };
  }, [onLiveDirtyFieldsChange]);

  const isFieldHighlighted = React.useCallback((field: string) => highlightedFieldSet.has(field), [highlightedFieldSet]);

  const isFieldFrozen = React.useCallback((field: string) => {
    return frozenFieldSet.has(field) || Boolean(liveFieldConflicts[field]);
  }, [frozenFieldSet, liveFieldConflicts]);

  // The ticket sits somewhere the requester does not work: offer their site, never take it. Same
  // rule and same one click as the grid layout's contact tile.
  const suggestedContactLocationId = onChangeLocation && !isFieldFrozen('location_id')
    ? contactLocationSuggestion(contactInfo, ticket.location_id)
    : null;

  const getFieldContainerClassName = React.useCallback((field: string) => {
    const classes = ['rounded-lg transition-colors duration-[600ms]'];

    if (isFieldHighlighted(field)) {
      classes.push('chip-primary px-3 py-2');
    }

    if (isFieldFrozen(field)) {
      classes.push('opacity-80');
    }

    return classes.join(' ');
  }, [isFieldFrozen, isFieldHighlighted]);

  const getEditingUsersForField = React.useCallback((field: string) => liveEditingUsers[field] ?? [], [liveEditingUsers]);

  const getEditingCaption = React.useCallback((field: string) => {
    const editingUsers = getEditingUsersForField(field);
    if (editingUsers.length === 0) {
      return null;
    }

    if (editingUsers.length === 1) {
      return t('liveUpdates.editing.single', '{{name}} is editing')
        .replace('{{name}}', editingUsers[0]);
    }

    return t(
      editingUsers.length === 2 ? 'liveUpdates.editing.multiple_one' : 'liveUpdates.editing.multiple_other',
      editingUsers.length === 2
        ? '{{name}} and {{count}} other are editing'
        : '{{name}} and {{count}} others are editing'
    )
      .replace('{{name}}', editingUsers[0])
      .replace('{{count}}', String(editingUsers.length - 1));
  }, [getEditingUsersForField, t]);

  const isFieldRemotelyEdited = React.useCallback((field: string) => {
    return getEditingUsersForField(field).length > 0;
  }, [getEditingUsersForField]);

  const createEditingFieldHandlers = React.useCallback((field: string) => ({
    onFocusCapture: () => {
      onLiveEditingFieldChange?.(field);
    },
    onBlurCapture: (event: React.FocusEvent<HTMLElement>) => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
        onLiveEditingFieldChange?.(null);
      }
    },
  }), [onLiveEditingFieldChange]);

  const handleKeepLiveConflict = React.useCallback((field: string) => {
    onKeepLiveConflict?.(field);
  }, [onKeepLiveConflict]);

  const handleTakeLiveConflict = React.useCallback((field: string) => {
    switch (field) {
      case 'contact_name_id':
        setShowContactPicker(false);
        setSelectedContactId(null);
        break;
      case 'client_id':
        setShowClientPicker(false);
        setSelectedClientId(null);
        break;
      case 'location_id':
        setShowLocationPicker(false);
        setSelectedLocationId(null);
        break;
      default:
        break;
    }

    onTakeLiveConflict?.(field);
  }, [onTakeLiveConflict]);

  const getConflictRemoteValue = React.useCallback((field: string): React.ReactNode => {
    switch (field) {
      case 'contact_name_id':
        return contactInfo?.full_name || t('properties.noContactSelected', 'No contact selected');
      case 'client_id':
        return client?.client_name || t('properties.notAvailable', 'N/A');
      case 'location_id': {
        const unnamedLocationLabel = t('quickAdd.unnamedLocation', 'Unnamed Location');
        if (ticket.location) {
          return formatLocationDisplay(ticket.location, unnamedLocationLabel);
        }
        const defaultLocation = locations.find((location) => location.is_default);
        return defaultLocation
          ? `${formatLocationDisplay(defaultLocation, unnamedLocationLabel)} ${t('properties.defaultSuffix', '(Default)')}`
          : t('properties.noLocationSpecified', 'No location specified');
      }
      default:
        return t('properties.notAvailable', 'N/A');
    }
  }, [client?.client_name, contactInfo?.full_name, locations, t, ticket.location]);

  const teamMembersOnTicket = React.useMemo(() => {
    return additionalAgents.filter(agent => agent.role === 'team_member');
  }, [additionalAgents]);

  useEffect(() => {
    if (!ticket.assigned_team_id || !tenant) {
      setTeamAvatarUrl(null);
      return;
    }
    const fetchTeamAvatar = async () => {
      try {
        const map = await getTeamAvatarUrlsBatchAction([ticket.assigned_team_id!], tenant);
        if (map && typeof (map as Map<string, string | null>).get === 'function') {
          setTeamAvatarUrl((map as Map<string, string | null>).get(ticket.assigned_team_id!) ?? null);
        } else {
          setTeamAvatarUrl((map as unknown as Record<string, string | null>)[ticket.assigned_team_id!] ?? null);
        }
      } catch {
        setTeamAvatarUrl(null);
      }
    };
    fetchTeamAvatar();
  }, [ticket.assigned_team_id, tenant]);

  useEffect(() => {
    if (!isRemoveTeamDialogOpen) return;
    setSelectedTeamMemberIds(teamMembersOnTicket.map(member => member.additional_user_id).filter(Boolean) as string[]);
  }, [isRemoveTeamDialogOpen, teamMembersOnTicket]);

  // Fetch scheduled hours from schedule entries
  useEffect(() => {
    const fetchScheduledHours = async () => {
      if (!ticket.ticket_id) return;
      
      try {
        // Use the server action to get scheduled hours
        const schedules = await getScheduledHoursForTicket(ticket.ticket_id);
        if (isReturnedActionError(schedules)) {
          console.warn('Unable to load scheduled hours:', getErrorMessage(schedules));
          setAgentSchedules([]);
          return;
        }
        setAgentSchedules(schedules);
      } catch (error) {
        console.error('Error fetching scheduled hours:', error);
      }
    };
    
    fetchScheduledHours();
  }, [ticket.ticket_id, userId]);

  // Fetch avatar URLs for primary + additional agents in a single batched call.
  useEffect(() => {
    if (!tenant) {
      setPrimaryAgentAvatarUrl(null);
      setAdditionalAgentAvatarUrls({});
      return;
    }

    const additionalAgentIds = additionalAgents
      .map(a => a.additional_user_id)
      .filter((id): id is string => Boolean(id));

    const userIds = Array.from(
      new Set(
        [ticket.assigned_to, ...additionalAgentIds].filter(
          (id): id is string => Boolean(id),
        ),
      ),
    );

    if (userIds.length === 0) {
      setPrimaryAgentAvatarUrl(null);
      setAdditionalAgentAvatarUrls({});
      return;
    }

    let cancelled = false;
    const fetchAvatarUrls = async () => {
      try {
        const result = await getUserAvatarUrlsBatchAction(userIds, tenant);
        if (cancelled) return;

        const lookup = (id: string): string | null => {
          if (result && typeof (result as Map<string, string | null>).get === 'function') {
            return (result as Map<string, string | null>).get(id) ?? null;
          }
          return (result as unknown as Record<string, string | null>)[id] ?? null;
        };

        setPrimaryAgentAvatarUrl(ticket.assigned_to ? lookup(ticket.assigned_to) : null);

        const avatarUrls: Record<string, string | null> = {};
        for (const id of additionalAgentIds) {
          avatarUrls[id] = lookup(id);
        }
        setAdditionalAgentAvatarUrls(avatarUrls);
      } catch (error) {
        if (cancelled) return;
        console.error('Error fetching agent avatar URLs:', error);
      }
    };

    fetchAvatarUrls();

    return () => {
      cancelled = true;
    };
  }, [ticket.assigned_to, additionalAgents, tenant]);

  // Fetch contact avatar URL
  useEffect(() => {
    const fetchContactAvatarUrl = async () => {
      if (!tenant || !contactInfo?.contact_name_id) return;

      try {
        const avatarUrl = await getContactAvatarUrlAction(contactInfo.contact_name_id, tenant);
        setContactAvatarUrl(avatarUrl);
      } catch (error) {
        console.error('Error fetching contact avatar URL:', error);
      }
    };

    fetchContactAvatarUrl();
  }, [contactInfo?.contact_name_id, tenant]);

  // Helper function to get scheduled hours for a specific agent
  const getAgentScheduledHours = (agentId: string): number => {
    const schedule = agentSchedules.find(s => s.userId === agentId);
    return schedule ? schedule.minutes : 0;
  };

  // Load ticket display settings (date/time format)
  useEffect(() => {
    const loadDisplay = async () => {
      try {
        const s = await getTicketingDisplaySettings();
        setShowWeekday(s?.showWeekday ?? false);
      } catch (e) {
        console.error('Failed to load ticketing display settings', e);
      }
    };
    loadDisplay();
  }, []);

  // Fetch appointment requests linked to this ticket
  useEffect(() => {
    const fetchAppointmentRequests = async () => {
      if (!ticket.ticket_id) return;
      try {
        const result = await getTicketAppointmentRequests(ticket.ticket_id);
        if (result.success && result.data) {
          setAppointmentRequests(result.data);
        } else if (result.error) {
          console.warn('Unable to load appointment requests:', result.error);
        }
      } catch (error) {
        console.error('Error fetching appointment requests:', error);
      }
    };
    fetchAppointmentRequests();
  }, [ticket.ticket_id]);

  return (
    <>
      <div className="flex-shrink-0 space-y-6">
      {!hideTimeEntry && (
      <ContentCard
        id={`${id}-time-entry`}
        collapsible
        defaultExpanded
        title={t('properties.timeEntry', 'Time Entry')}
        headerIcon={<Clock className="w-5 h-5" />}
      >
        <div className="space-y-4">
          {ticket.ticket_id && (
            <TicketStopwatchControls
              id={`${id}-timer`}
              ticketId={ticket.ticket_id}
              variant="card"
              enabled={liveTicketTimerEnabled}
              timeDescription={timeDescription}
              onTimeDescriptionChange={onTimeDescriptionChange}
              masterTicketId={ticket.master_ticket_id ?? null}
              onTimeEntryLogged={onTimeEntryLogged}
            />
          )}
          {dataSource.capabilities.timeEntryCreate && <Button
            {...withDataAutomationId({ id: `${id}-add-time-entry-btn` })}
            type="button"
            className={`w-full mt-4 flex items-center justify-center`}
            onClick={onAddTimeEntry}
            disabled={isLaunchingTimeEntry}
          >
            <span className="mr-2">{t('properties.addTimeEntry', 'Add Time Entry')}</span>
            {isLaunchingTimeEntry ? (
              <Spinner size="button" variant="inverted" />
            ) : (
              <svg xmlns="http://www.w3.org/2000/svg" className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="#D6BBFB">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15.232 5.232l3.536 3.536m-2.036-5.036a2.5 2.5 0 113.536 3.536L6.5 21.036H3v-3.572L16.732 3.732z" />
              </svg>
            )}
          </Button>}

          {ticket.ticket_id && userId && (
            <TicketTimeEntries
              id={id}
              ticketId={ticket.ticket_id}
              currentUserId={userId}
              showWeekday={showWeekday}
              refreshKey={timeEntriesRefreshKey}
              onEditEntry={onEditTimeEntry}
              onDeleteEntry={onDeleteTimeEntry}
              onOpenSourceComment={onOpenSourceComment}
            />
          )}

          {/* Same placement as the Grid time tile: next to the time summary. */}
          {timeSummarySlot}
        </div>
      </ContentCard>
      )}
      {hideTimeEntry && timeSummarySlot ? (
        <ContentCard
          id={`${id}-time-summary-card`}
          collapsible
          defaultExpanded
          title={t('properties.timeEntry', 'Time Entry')}
          headerIcon={<Clock className="w-5 h-5" />}
        >
          {timeSummarySlot}
        </ContentCard>
      ) : null}

      <ContentCard
        id={`${id}-contact-info`}
        collapsible
        defaultExpanded
        title={t('properties.contactInfo', 'Contact Info')}
        headerIcon={<Building className="w-5 h-5" />}
      >
        <div className="space-y-2">
          <div
            className={getFieldContainerClassName('contact_name_id')}
            data-live-field="contact_name_id"
            data-live-highlighted={isFieldHighlighted('contact_name_id') ? 'true' : undefined}
            data-live-conflict={liveFieldConflicts.contact_name_id ? 'true' : undefined}
            data-live-editing={isFieldRemotelyEdited('contact_name_id') ? 'true' : undefined}
            {...createEditingFieldHandlers('contact_name_id')}
          >
            <h5 className="font-bold">{t('properties.contact', 'Contact')}</h5>
            <div className="space-y-2">
              <div className={`flex items-center justify-between transition-opacity ${isFieldRemotelyEdited('contact_name_id') ? 'opacity-60' : ''}`}>
                <div className="flex items-center space-x-2">
                  <EntityChip
                    kind="contact"
                    id={contactInfo?.contact_name_id ?? null}
                    name={contactInfo?.full_name}
                    imageUrl={contactAvatarUrl}
                    tags={displayTags?.contact}
                    maxBadges={3}
                    buttonId={`${id}-contact-name`}
                    onClick={contactInfo ? onContactClick : undefined}
                    emptyLabel={t('properties.noContactSelected', 'No contact selected')}
                  />
                  <Button
                    {...withDataAutomationId({ id: `${id}-toggle-contact-picker-btn` })}
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      if (!showContactPicker) {
                        setSelectedContactId(null);
                        setSelectedContactGroupId(ticket.contact_group_id ?? null);
                      }
                      setShowContactPicker(!showContactPicker);
                    }}
                    className="p-1 h-auto"
                    disabled={isFieldFrozen('contact_name_id')}
                  >
                    <Edit2 className="h-3 w-3" />
                  </Button>
                </div>
                {contactInfo && showContactPicker && (
                  <Button
                    {...withDataAutomationId({ id: `${id}-remove-contact-btn` })}
                    variant="ghost"
                    size="sm"
                    onClick={() => onChangeContact(null)}
                    className="p-1 h-auto text-red-500 hover:text-red-700"
                    disabled={isFieldFrozen('contact_name_id')}
                  >
                    <X className="h-3 w-3" />
                  </Button>
                )}
              </div>
              {showContactPicker && (
                <div className="space-y-2">
                  <div className="flex items-center group">
                    <ContactPicker
                      {...withDataAutomationId({ id: `${id}-contact-picker` })}
                      contacts={pickerContacts}
                      value={selectedContactId ?? contactInfo?.contact_name_id ?? ''}
                      onValueChange={setSelectedContactId}
                      clientId={client?.client_id}
                      placeholder={t('properties.selectOrChangeContact', 'Select or change contact')}
                      onAddNew={canCreateContact ? () => setIsQuickAddContactOpen(true) : undefined}
                      groups={canEditContactGroup ? contactGroups : undefined}
                      contactGroupId={selectedContactGroupId}
                      onContactGroupChange={canEditContactGroup ? setSelectedContactGroupId : undefined}
                    />
                  </div>
                  <div className="flex justify-end space-x-2">
                    <Button
                      {...withDataAutomationId({ id: `${id}-cancel-contact-picker-btn` })}
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        setShowContactPicker(false);
                        setSelectedContactId(null);
                      }}
                      disabled={isFieldFrozen('contact_name_id')}
                    >
                      {t('actions.cancel', 'Cancel')}
                    </Button>
                    <Button
                      {...withDataAutomationId({ id: `${id}-save-contact-picker-btn` })}
                      variant="default"
                      size="sm"
                      onClick={() => {
                        // Each audience is written only when it changed, so saving a
                        // group never re-prompts (or clears) the requester contact.
                        if (selectedContactId !== null && (selectedContactId || null) !== (contactInfo?.contact_name_id ?? null)) {
                          onChangeContact(selectedContactId || null);
                        }
                        if (canEditContactGroup && selectedContactGroupId !== (ticket.contact_group_id ?? null)) {
                          void onChangeContactGroup?.(selectedContactGroupId);
                        }
                        setShowContactPicker(false);
                      }}
                      disabled={isFieldFrozen('contact_name_id')}
                    >
                      {t('actions.save', 'Save')}
                    </Button>
                  </div>
                </div>
              )}
            </div>
            {/* Where this person works, the same line the grid layout's contact tile shows. */}
            {requesterLocation ? (
              <p id={`${id}-contact-location`} className="mt-1 text-sm text-gray-600">
                {requesterLocation.name}
              </p>
            ) : null}
            {ticket.contact_group_id ? (
              <div className="mt-2 border-t border-[rgb(var(--color-border-100))] pt-2" id={`${id}-contact-group`}>
                <div className="flex items-center justify-between">
                  <h5 className="text-sm font-medium">{t('properties.contactGroup', 'Contact group')}</h5>
                  {showContactPicker && canEditContactGroup ? (
                    <Button
                      {...withDataAutomationId({ id: `${id}-remove-contact-group-btn` })}
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        void onChangeContactGroup?.(null);
                        setShowContactPicker(false);
                        setSelectedContactId(null);
                      }}
                      className="p-1 h-auto text-red-500 hover:text-red-700"
                      aria-label={t('bento.tiles.clearContactGroup', 'Clear contact group')}
                      title={t('bento.tiles.clearContactGroup', 'Clear contact group')}
                    >
                      <X className="h-3 w-3" />
                    </Button>
                  ) : null}
                </div>
                <ContactGroupTicketInfo
                  id={`${id}-contact-group-info`}
                  groupId={ticket.contact_group_id}
                  group={ticketContactGroup}
                  ticketId={ticket.ticket_id}
                  onOpen={onContactGroupClick}
                  fallbackName={t('properties.contactGroupAssigned', 'Group assigned')}
                />
              </div>
            ) : null}
            {suggestedContactLocationId ? (
              <button
                {...withDataAutomationId({ id: `${id}-contact-use-location` })}
                type="button"
                className="mt-1 text-xs text-[rgb(var(--color-primary-600))] hover:underline text-left"
                onClick={() => onChangeLocation?.(suggestedContactLocationId)}
              >
                {t('bento.tiles.useContactLocation', 'Use contact\'s location')}
              </button>
            ) : null}
            {getEditingCaption('contact_name_id') ? (
              <p className="mt-2 text-xs text-slate-500">{getEditingCaption('contact_name_id')}</p>
            ) : null}
            {liveFieldConflicts.contact_name_id ? (
              <FieldConflictBanner
                remoteAuthor={liveFieldConflicts.contact_name_id.updatedBy.displayName}
                remoteAt={liveFieldConflicts.contact_name_id.updatedAt}
                remoteValue={getConflictRemoteValue('contact_name_id')}
                onKeepYours={() => handleKeepLiveConflict('contact_name_id')}
                onTakeTheirs={() => handleTakeLiveConflict('contact_name_id')}
              />
            ) : null}
          </div>
          {renderQuickAddContact({
            isOpen: isQuickAddContactOpen,
            onClose: () => setIsQuickAddContactOpen(false),
            onContactAdded: (newContact) => {
              setPickerContacts((prevContacts) => {
                const existingIndex = prevContacts.findIndex((contact) => contact.contact_name_id === newContact.contact_name_id);
                if (existingIndex >= 0) {
                  const nextContacts = [...prevContacts];
                  nextContacts[existingIndex] = newContact;
                  return nextContacts;
                }
                return [...prevContacts, newContact];
              });
              setSelectedContactId(newContact.contact_name_id);
              setIsQuickAddContactOpen(false);
              setShowContactPicker(true);
            },
            selectedClientId: ticket.client_id || client?.client_id,
          })}
          <div>
            <h5 className="font-bold">{t('properties.createdBy', 'Created By')}</h5>
            <p className="text-sm">
              {ticketCreatorName(createdByUser, ticket) ?? t('properties.notAvailable', 'N/A')}
            </p>
          </div>
          <div>
            <h5 className="font-bold">{t('fields.created', 'Created')}</h5>
            <p className="text-sm">
              {(() => {
                if (!ticket.entered_at) return t('properties.notAvailable', 'N/A');
                try {
                  return formatTicketDateTime(ticket.entered_at, locale, getUserTimeZone(), dateFormat, showWeekday);
                } catch (e) {
                  return ticket.entered_at;
                }
              })()}
            </p>
          </div>
          <div
            className={getFieldContainerClassName('client_id')}
            data-live-field="client_id"
            data-live-highlighted={isFieldHighlighted('client_id') ? 'true' : undefined}
            data-live-conflict={liveFieldConflicts.client_id ? 'true' : undefined}
            data-live-editing={isFieldRemotelyEdited('client_id') ? 'true' : undefined}
            {...createEditingFieldHandlers('client_id')}
          >
            <h5 className="font-bold">{t('fields.client', 'Client')}</h5>
            <div className="space-y-2">
              <div className={`flex items-center space-x-2 transition-opacity ${isFieldRemotelyEdited('client_id') ? 'opacity-60' : ''}`}>
                <EntityChip
                  kind="client"
                  id={client?.client_id ?? null}
                  name={client?.client_name}
                  imageUrl={client?.logoUrl}
                  tags={displayTags?.client}
                  maxBadges={3}
                  buttonId={`${id}-client-name`}
                  onClick={client ? onClientClick : undefined}
                  emptyLabel={t('properties.notAvailable', 'N/A')}
                />
                <Button
                  {...withDataAutomationId({ id: `${id}-show-client-picker-btn` })}
                  variant="ghost"
                  size="sm"
                  onClick={() => setShowClientPicker(!showClientPicker)}
                  className="p-1 h-auto"
                  disabled={isFieldFrozen('client_id')}
                >
                  <Edit2 className="h-3 w-3" />
                </Button>
              </div>
              {showClientPicker && (
                <div className="space-y-2">
                  <div className="flex items-center group relative">
                    <div className="w-full">
                      <ClientPicker
                        {...withDataAutomationId({ id: `${id}-client-picker` })}
                        searchClients={searchClientsForPicker}
                        onSelect={setSelectedClientId}
                        selectedClientId={selectedClientId || client?.client_id || ''}
                        filterState={clientFilterState}
                        onFilterStateChange={onClientFilterStateChange}
                        clientTypeFilter={clientTypeFilter}
                        onClientTypeFilterChange={onClientTypeFilterChange}
                        fitContent={false}
                      />
                    </div>
                  </div>
                  <div className="flex justify-end space-x-2">
                    <Button
                      {...withDataAutomationId({ id: `${id}-cancel-client-picker-btn` })}
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        setShowClientPicker(false);
                        setSelectedClientId(null);
                      }}
                      disabled={isFieldFrozen('client_id')}
                    >
                      {t('actions.cancel', 'Cancel')}
                    </Button>
                    <Button
                      {...withDataAutomationId({ id: `${id}-save-client-picker-btn` })}
                      variant="default"
                      size="sm"
                      onClick={() => {
                        if (selectedClientId) {
                          onChangeClient(selectedClientId);
                        }
                        setShowClientPicker(false);
                      }}
                      disabled={isFieldFrozen('client_id')}
                    >
                      {t('actions.save', 'Save')}
                    </Button>
                  </div>
                </div>
              )}
            </div>
            {getEditingCaption('client_id') ? (
              <p className="mt-2 text-xs text-slate-500">{getEditingCaption('client_id')}</p>
            ) : null}
            {liveFieldConflicts.client_id ? (
              <FieldConflictBanner
                remoteAuthor={liveFieldConflicts.client_id.updatedBy.displayName}
                remoteAt={liveFieldConflicts.client_id.updatedAt}
                remoteValue={getConflictRemoteValue('client_id')}
                onKeepYours={() => handleKeepLiveConflict('client_id')}
                onTakeTheirs={() => handleTakeLiveConflict('client_id')}
              />
            ) : null}
          </div>
          {client && locations.length > 0 && (
            <div
              className={getFieldContainerClassName('location_id')}
              data-live-field="location_id"
              data-live-highlighted={isFieldHighlighted('location_id') ? 'true' : undefined}
              data-live-conflict={liveFieldConflicts.location_id ? 'true' : undefined}
              data-live-editing={isFieldRemotelyEdited('location_id') ? 'true' : undefined}
              {...createEditingFieldHandlers('location_id')}
            >
              <h5 className="font-bold">{t('properties.location', 'Location')}</h5>
              <div className="space-y-2">
                <div className={`flex items-center space-x-2 transition-opacity ${isFieldRemotelyEdited('location_id') ? 'opacity-60' : ''}`}>
                  <p className="text-sm">
                    {(() => {
                      const unnamedLocationLabel = t('quickAdd.unnamedLocation', 'Unnamed Location');
                      const defaultSuffix = t('properties.defaultSuffix', '(Default)');
                      // If ticket has a location, show it
                      if (ticket.location) {
                        return formatLocationDisplay(ticket.location, unnamedLocationLabel);
                      }
                      // Otherwise, show the default location if one exists
                      const defaultLocation = locations.find(l => l.is_default);
                      if (defaultLocation) {
                        return `${formatLocationDisplay(defaultLocation, unnamedLocationLabel)} ${defaultSuffix}`;
                      }
                      // Otherwise show no location
                      return t('properties.noLocationSpecified', 'No location specified');
                    })()}
                  </p>
                  <Button
                    {...withDataAutomationId({ id: `${id}-show-location-picker-btn` })}
                    variant="ghost"
                    size="sm"
                    onClick={() => setShowLocationPicker(!showLocationPicker)}
                    className="p-1 h-auto"
                    disabled={isFieldFrozen('location_id') || !dataSource.capabilities.locationEdit}
                  >
                    <Edit2 className="h-3 w-3" />
                  </Button>
                </div>
                {showLocationPicker && (
                  <div className="space-y-2">
                    <CustomSelect
                      {...withDataAutomationId({ id: `${id}-location-select` })}
                      value={selectedLocationId || ticket.location?.location_id || 'none'}
                      onValueChange={(value) => setSelectedLocationId(value === 'none' ? null : value)}
                      options={[
                        { value: 'none', label: t('properties.noSpecificLocation', 'No specific location') },
                        ...locations.map((location) => ({
                          value: location.location_id,
                          label: formatLocationDisplay(
                            location,
                            t('quickAdd.unnamedLocation', 'Unnamed Location')
                          ) + (location.is_default ? ` ${t('properties.defaultSuffix', '(Default)')}` : '')
                        }))
                      ]}
                      placeholder={t('properties.selectLocation', 'Select location')}
                      className="w-full"
                      disabled={isFieldFrozen('location_id')}
                    />
                    <div className="flex justify-end space-x-2">
                      <Button
                        {...withDataAutomationId({ id: `${id}-cancel-location-picker-btn` })}
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          setShowLocationPicker(false);
                          setSelectedLocationId(null);
                        }}
                        disabled={isFieldFrozen('location_id')}
                      >
                        {t('actions.cancel', 'Cancel')}
                      </Button>
                      <Button
                        {...withDataAutomationId({ id: `${id}-save-location-picker-btn` })}
                        variant="default"
                        size="sm"
                        onClick={() => {
                          if (onChangeLocation) {
                            onChangeLocation(selectedLocationId);
                          }
                          setShowLocationPicker(false);
                        }}
                        disabled={isFieldFrozen('location_id')}
                      >
                        {t('actions.save', 'Save')}
                      </Button>
                    </div>
                  </div>
                )}
              </div>
              {getEditingCaption('location_id') ? (
                <p className="mt-2 text-xs text-slate-500">{getEditingCaption('location_id')}</p>
              ) : null}
              {liveFieldConflicts.location_id ? (
                <FieldConflictBanner
                  remoteAuthor={liveFieldConflicts.location_id.updatedBy.displayName}
                  remoteAt={liveFieldConflicts.location_id.updatedAt}
                  remoteValue={getConflictRemoteValue('location_id')}
                  onKeepYours={() => handleKeepLiveConflict('location_id')}
                  onTakeTheirs={() => handleTakeLiveConflict('location_id')}
                />
              ) : null}
            </div>
          )}
          {/*
            Billing profile (F047). Renders nothing while the client has a
            single profile — the picker itself owns that rule — and is never
            required: a technician who leaves it alone still gets a correctly
            attributed charge from the contract or the client default.
          */}
          {client && onChangeBillingProfile && dataSource.capabilities.billing && (
            <BillingProfilePicker
              id={`${id}-billing-profile-picker`}
              clientId={ticket.client_id}
              loadProfiles={getClientBillingProfiles}
              value={ticket.billing_profile_id ?? null}
              onChange={onChangeBillingProfile}
              label={t('properties.billingProfile', 'Billing profile')}
              unassignedLabel={t('properties.billingProfileUnassigned', 'Use the default profile')}
              hint={t(
                'properties.billingProfileHint',
                "Only used when no contract assigns this work to a profile.",
              )}
              disabled={isFieldFrozen('billing_profile_id')}
              className="mt-2"
            />
          )}
          {!ticket.contact_group_id ? (
            <>
          {(() => {
            // Labelled by whose number it actually is: the contact's direct
            // line and the client's switchboard are not interchangeable, and an
            // unlabelled number does not say which one the technician is dialling.
            const resolved = resolveTicketCallPhoneWithSource({
              contact: contactInfo,
              locationPhone: null,
              clientPhone: client?.phone_no,
            });
            const heading = resolved?.source === 'contact'
              ? t('properties.contactPhone', 'Contact Phone')
              : t('properties.clientPhone', 'Client Phone');
            return (
              <div>
                <h5 className="font-bold" id="ticket-contact-phone-label">{heading}</h5>
                <p className="text-sm">
                  {resolved
                    ? (
                        <CallLink
                          id="ticket-contact-phone-call"
                          phoneNumber={resolved.phone}
                          callIntent={ticket.ticket_id ? { ticketId: ticket.ticket_id } : undefined}
                        />
                      )
                    : t('properties.notAvailable', 'N/A')}
                </p>
              </div>
            );
          })()}
          <div>
            <h5 className="font-bold">
              {contactInfo
                ? t('properties.contactEmail', 'Contact Email')
                : t('properties.clientEmail', 'Client Email')}
            </h5>
            <p className="text-sm">
              {contactInfo?.email || client?.email || t('properties.notAvailable', 'N/A')}
            </p>
          </div>
            </>
          ) : null}
        </div>
      </ContentCard>

      <ContentCard
        id={`${id}-agent-team`}
        collapsible
        defaultExpanded={!isAgentTeamEmpty}
        title={t('properties.agentTeam', 'Agent team')}
        headerIcon={<Users className="w-5 h-5" />}
        count={(ticket.assigned_to ? 1 : 0) + additionalAgents.length}
      >
        <div className="flex items-center justify-end mb-4">
          {/* Appointment Requests Indicator */}
          {appointmentRequests.length > 0 && (
            <div className="relative">
              <button
                type="button"
                onClick={() => setShowAppointmentTooltip(prev => !prev)}
                className="flex items-center text-sm text-blue-600 dark:text-blue-400 hover:text-blue-800 dark:hover:text-blue-300 p-1.5 rounded hover:bg-blue-50 dark:hover:bg-blue-900/30"
                title={t('properties.appointmentRequests', 'Appointment requests')}
              >
                <CalendarCheck className="h-4 w-4 mr-1" />
                <span>{appointmentRequests.length}</span>
              </button>

              {showAppointmentTooltip && (
                <>
                  {/* Backdrop to close dropdown */}
                  <div className="fixed inset-0 z-40" onClick={() => setShowAppointmentTooltip(false)} />
                  <div className="absolute right-0 top-full mt-2 w-72 bg-white border border-gray-200 rounded-lg shadow-lg z-50 p-3 max-h-48 overflow-y-auto">
                    <div className="space-y-1">
                      {appointmentRequests.map((request: any, index: number) => {
                        // Normalize PG DATE/TIME values
                        const dateVal = request.requested_date;
                        const dateStr = dateVal instanceof Date
                          ? dateVal.toISOString().split('T')[0]
                          : typeof dateVal === 'string' ? dateVal.slice(0, 10) : null;
                        const timeStr = typeof request.requested_time === 'string'
                          ? request.requested_time.slice(0, 5) : null;
                        let displayDateTime = t('properties.notAvailable', 'N/A');
                        if (dateStr && timeStr) {
                          try {
                            const dt = fromZonedTime(`${dateStr}T${timeStr}:00`, request.requester_timezone || 'UTC');
                            if (!isNaN(dt.getTime())) {
                              displayDateTime = formatDate(dt, {
                                month: 'short', day: 'numeric',
                                hour: '2-digit', minute: '2-digit'
                              });
                            }
                          } catch { /* fallback */ }
                        }

                        const statusColor = request.status === 'pending' ? 'bg-yellow-100 dark:bg-yellow-900/30 text-yellow-800 dark:text-yellow-300' :
                          request.status === 'approved' ? 'bg-green-100 dark:bg-green-900/30 text-green-800 dark:text-green-300' :
                          request.status === 'declined' ? 'bg-red-100 dark:bg-red-900/30 text-red-800 dark:text-red-300' :
                          'bg-gray-100 dark:bg-gray-800/30 text-gray-800 dark:text-gray-300';

                        return (
                          <button
                            key={request.appointment_request_id}
                            type="button"
                            onClick={() => {
                              setShowAppointmentTooltip(false);
                              openDrawer(
                                <div className="p-6 space-y-4">
                                  <h2 className="text-lg font-semibold">{t('properties.appointmentRequest', 'Appointment Request')}</h2>
                                  <div className="space-y-3">
                                    <div>
                                      <span className="text-sm text-gray-500">{t('properties.service', 'Service')}</span>
                                      <p className="text-sm font-medium">{request.service_name || t('properties.notAvailable', 'N/A')}</p>
                                    </div>
                                    <div>
                                      <span className="text-sm text-gray-500">{t('fields.status', 'Status')}</span>
                                      <p><span className={`text-xs px-2 py-0.5 rounded ${statusColor}`}>{request.status}</span></p>
                                    </div>
                                    <div>
                                      <span className="text-sm text-gray-500">{t('properties.requestedDateTime', 'Requested Date & Time')}</span>
                                      <p className="text-sm font-medium">{displayDateTime}</p>
                                    </div>
                                    <div>
                                      <span className="text-sm text-gray-500">{t('properties.duration', 'Duration')}</span>
                                      <p className="text-sm font-medium">{request.requested_duration} {t('ticketSection.minutes', 'minutes')}</p>
                                    </div>
                                    {request.description && (
                                      <div>
                                        <span className="text-sm text-gray-500">{t('fields.description', 'Description')}</span>
                                        <p className="text-sm">{request.description}</p>
                                      </div>
                                    )}
                                    {request.contact_name && (
                                      <div>
                                        <span className="text-sm text-gray-500">{t('properties.contact', 'Contact')}</span>
                                        <p className="text-sm font-medium">{request.contact_name}</p>
                                      </div>
                                    )}
                                    {request.approved_at && (
                                      <div>
                                        <span className="text-sm text-gray-500">{t('properties.approvedAt', 'Approved At')}</span>
                                        <p className="text-sm font-medium">
                                          {formatDate(new Date(request.approved_at), {
                                            month: 'short', day: 'numeric', year: 'numeric',
                                            hour: '2-digit', minute: '2-digit'
                                          })}
                                        </p>
                                      </div>
                                    )}
                                    {request.decline_reason && (
                                      <div>
                                        <span className="text-sm text-gray-500">{t('properties.declineReason', 'Decline Reason')}</span>
                                        <p className="text-sm text-red-600">{request.decline_reason}</p>
                                      </div>
                                    )}
                                  </div>
                                </div>
                              );
                            }}
                            className={`block w-full text-left p-2 rounded hover:bg-gray-50 cursor-pointer ${index > 0 ? 'border-t border-gray-100' : ''}`}
                          >
                            <div className="flex items-center justify-between mb-1">
                              <span className="text-xs font-medium text-gray-900 truncate">
                                {request.service_name || t('properties.appointmentFallback', 'Appointment')}
                              </span>
                              <span className={`text-xs px-1.5 py-0.5 rounded ${statusColor}`}>
                                {request.status}
                              </span>
                            </div>
                            <div className="text-xs text-gray-500 flex items-center gap-2">
                              <span className="flex items-center">
                                <CalendarIcon className="h-3 w-3 mr-0.5" />
                                {displayDateTime}
                              </span>
                              <span className="flex items-center">
                                <Clock className="h-3 w-3 mr-0.5" />
                                {request.requested_duration}m
                              </span>
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </>
              )}
            </div>
          )}
        </div>
        {ticket.assigned_team_id && (
          <div className="mb-4">
            <div className="flex items-center gap-2">
              <div className="flex items-center gap-1 bg-gray-100 rounded-full pl-1 pr-2 py-1">
                <TeamAvatar
                  teamId={ticket.assigned_team_id!}
                  teamName={team?.team_name || t('properties.team', 'Team')}
                  avatarUrl={teamAvatarUrl}
                  size="sm"
                />
                <span className="text-sm">{team?.team_name || t('properties.assignedTeamFallback', 'Assigned Team')}</span>
                <div
                  role="button"
                  tabIndex={0}
                  onClick={() => setIsRemoveTeamDialogOpen(true)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      setIsRemoveTeamDialogOpen(true);
                    }
                  }}
                  className="ml-1 p-1 hover:bg-gray-200 rounded-full cursor-pointer"
                >
                  <X className="w-3 h-3" />
                </div>
              </div>
              <span className="text-xs text-gray-500">
                {t('properties.lead', 'Lead')}: {team?.members?.find(m => m.role === 'lead' || m.user_id === team.manager_id)
                  ? `${team.members.find(m => m.role === 'lead' || m.user_id === team.manager_id)!.first_name || ''} ${team.members.find(m => m.role === 'lead' || m.user_id === team.manager_id)!.last_name || ''}`.trim()
                  : t('properties.unknown', 'Unknown')}
              </span>
            </div>
          </div>
        )}
        <div className="space-y-4">
          {/* Primary Agent */}
          <div>
            <h5 className="font-bold mb-2">{t('properties.primaryAgent', 'Primary Agent')}</h5>
            {ticket.assigned_to ? (
              <div
                className={`flex items-center space-x-2 p-2 rounded ${disableAgentSchedule ? '' : 'cursor-pointer hover:bg-gray-50'}`}
                onClick={disableAgentSchedule ? undefined : () => onAgentClick(ticket.assigned_to!)}
              >
                <UserAvatar
                  {...withDataAutomationId({ id: `${id}-primary-agent-avatar` })}
                  userId={ticket.assigned_to}
                  userName={`${availableAgents.find(a => a.user_id === ticket.assigned_to)?.first_name || ''} ${availableAgents.find(a => a.user_id === ticket.assigned_to)?.last_name || ''}`}
                  avatarUrl={primaryAgentAvatarUrl}
                  size="sm"
                />
                <div className="flex flex-col">
                  <span className="text-sm">
                    {(() => {
                      const assignedAgent = availableAgents.find(a => a.user_id === ticket.assigned_to);
                      if (!assignedAgent) {
                        return t('properties.unknownAgent', 'Unknown Agent');
                      }

                      const fullName = `${assignedAgent.first_name || ''} ${assignedAgent.last_name || ''}`.trim();
                      return fullName || t('properties.unknownAgent', 'Unknown Agent');
                    })()}
                  </span>
                  {getAgentScheduledHours(ticket.assigned_to!) > 0 && (
                    <div className="flex items-center text-xs text-gray-500 mt-1">
                      <Clock className="w-3 h-3 mr-1" />
                      <span>
                        {t('properties.scheduled', 'Scheduled: {{time}}', {
                          time: formatMinutesAsHoursAndMinutes(getAgentScheduledHours(ticket.assigned_to!)),
                        })}
                      </span>
                    </div>
                  )}
                </div>
              </div>
            ) : (
              <p className="text-sm text-gray-500">{t('properties.noPrimaryAgentAssigned', 'No primary agent assigned')}</p>
            )}
          </div>

          {/* Team - Commented out for now
          <div>
            <h5 className="font-bold mb-2">Team</h5>
            {team ? (
              <div className="text-sm">
                <p>{team.team_name}</p>
                <p className="text-gray-500">
                  Manager: {team.members.find(m => m.user_id === team.manager_id)?.first_name || 'Unknown Manager'}
                </p>
              </div>
            ) : (
              <p className="text-sm text-gray-500">No team assigned</p>
            )}
          </div>
          */}

          {/* Additional Agents */}
          {!isFieldFrozen('additional_agents') && <div>
            <h5 className="font-bold mb-2">{t('properties.additionalAgents', 'Additional Agents')}</h5>
            <MultiUserAndTeamPicker
              id={`${id}-additional-agents`}
              values={additionalAgents.filter(a => a.additional_user_id).map(a => a.additional_user_id!)}
              getUserAvatarUrlsBatch={getUserAvatarUrlsBatchAction}
              getTeamAvatarUrlsBatch={getTeamAvatarUrlsBatchAction}
              teams={teams}
              teamSectionLabel={t('quickAdd.addTeamMembers', 'Add Team Members')}
              onTeamValuesChange={(selectedTeamIds) => {
                // When a team is selected, assign the team — assignTeamToTicket already
                // expands team members into ticket_resources, so we must NOT also call
                // onAddAgent for each member (that would cause duplicate-insert errors).
                for (const teamId of selectedTeamIds) {
                  if (ticket.assigned_team_id && onRemoveTeamAssignment) {
                    // A team is already assigned — show the removal dialog first,
                    // then assign the new team after the user confirms.
                    setPendingSwitchTeamId(teamId);
                    setIsRemoveTeamDialogOpen(true);
                  } else if (onAssignTeam) {
                    onAssignTeam(teamId);
                  }
                }
              }}
              onValuesChange={async (newUserIds) => {
                if (isProcessingAgentsRef.current) {
                  return;
                }
                isProcessingAgentsRef.current = true;

                try {
                  const currentUserIds = additionalAgents
                    .filter(a => a.additional_user_id)
                    .map(a => a.additional_user_id!);

                  const addedUserIds = newUserIds.filter(id => !currentUserIds.includes(id));
                  const removedUserIds = currentUserIds.filter(id => !newUserIds.includes(id));

                  for (const userId of addedUserIds) {
                    await onAddAgent(userId);
                  }

                  for (const userId of removedUserIds) {
                    const agent = additionalAgents.find(a => a.additional_user_id === userId);
                    if (agent?.assignment_id) {
                      await onRemoveAgent(agent.assignment_id);
                    }
                  }
                } finally {
                  isProcessingAgentsRef.current = false;
                }
              }}
              users={assignableAgentsOf(availableAgents).filter(agent => agent.user_id !== ticket.assigned_to)}
              size="sm"
              placeholder={t('properties.selectAdditionalAgents', 'Select additional agents...')}
              onUserClick={disableAgentSchedule ? undefined : onAgentClick}
              userClickLabel={t('bento.hero.viewSchedule', 'View schedule')}
            />
          </div>}
        </div>
      </ContentCard>

      {!isFieldFrozen('watch_list') && <TicketWatchListCard
        id={`${id}-watch-list`}
        attributes={ticket.attributes}
        onAddWatchers={onAddWatchers}
        onSetWatcherActive={onSetWatcherActive}
        onRemoveWatcher={onRemoveWatcher}
        watchListSaving={watchListSaving}
        internalUsers={availableAgents}
        clientContacts={contacts}
        allContacts={allContactsForWatchList}
        allContactsLoading={allContactsForWatchListLoading}
        onLoadAllContacts={onLoadAllContactsForWatchList}
        teams={teams}
        getUserAvatarUrlsBatch={getUserAvatarUrlsBatchAction}
        getTeamAvatarUrlsBatch={getTeamAvatarUrlsBatchAction}
      />}


      {dataSource.capabilities.fixedFeeServices && !hideMaterials && ticket.ticket_id && ticket.client_id && (
        <TicketFixedFeeServicesCard ticketId={ticket.ticket_id} />
      )}
      {!hideMaterials && ticket.ticket_id && ticket.client_id && (
        <TicketMaterialsCard
          ticketId={ticket.ticket_id}
          clientId={ticket.client_id}
        />
      )}

      {surveySummaryCard}

      {seatEffortCard}

    </div>
      {ticket.assigned_team_id && (() => {
        const removeTeamFooter = (
          <div className="flex justify-end space-x-2">
            <Button
              id="remove-team-cancel-btn"
              variant="outline"
              onClick={() => {
                setPendingSwitchTeamId(null);
                setIsRemoveTeamDialogOpen(false);
              }}
            >
              {t('actions.cancel', 'Cancel')}
            </Button>
            <Button
              id="remove-team-confirm-btn"
              variant="default"
              onClick={async () => {
                if (onRemoveTeamAssignment) {
                  await onRemoveTeamAssignment(
                    removeTeamMode,
                    removeTeamMode === 'selective' ? selectedTeamMemberIds : undefined
                  );
                }
                // If switching to a new team, assign it after the old one is removed
                if (pendingSwitchTeamId && onAssignTeam) {
                  await onAssignTeam(pendingSwitchTeamId);
                }
                setPendingSwitchTeamId(null);
                setIsRemoveTeamDialogOpen(false);
              }}
            >
              {t('actions.confirm', 'Confirm')}
            </Button>
          </div>
        );
        return (
        <Dialog
          isOpen={isRemoveTeamDialogOpen}
          onClose={() => {
            setPendingSwitchTeamId(null);
            setIsRemoveTeamDialogOpen(false);
          }}
          title={pendingSwitchTeamId
            ? t('properties.switchTeamAssignment', 'Switch team assignment')
            : t('properties.removeTeamAssignment', 'Remove team assignment')}
          id={`${id}-remove-team-dialog`}
          footer={removeTeamFooter}
        >
        <DialogContent className="space-y-4">
          <div className="space-y-3">
            <label className="flex items-start gap-2 text-sm">
              <input
                type="radio"
                name="remove-team-mode"
                value="remove_all"
                checked={removeTeamMode === 'remove_all'}
                onChange={() => setRemoveTeamMode('remove_all')}
              />
              <span>{t('properties.removeTeamMode.removeAll', 'Remove all team members')}</span>
            </label>
            <label className="flex items-start gap-2 text-sm">
              <input
                type="radio"
                name="remove-team-mode"
                value="keep_all"
                checked={removeTeamMode === 'keep_all'}
                onChange={() => setRemoveTeamMode('keep_all')}
              />
              <span>{t('properties.removeTeamMode.keepAll', 'Keep all team members as individual agents')}</span>
            </label>
            <label className="flex items-start gap-2 text-sm">
              <input
                type="radio"
                name="remove-team-mode"
                value="selective"
                checked={removeTeamMode === 'selective'}
                onChange={() => setRemoveTeamMode('selective')}
              />
              <span>{t('properties.removeTeamMode.selective', 'Select individual members to keep/remove')}</span>
            </label>
          </div>
          {removeTeamMode === 'selective' && (
            <div className="space-y-2 border border-gray-100 rounded p-3">
              {teamMembersOnTicket.length === 0 ? (
                <div className="text-sm text-gray-500">{t('properties.noTeamMembersFound', 'No team members found on this ticket.')}</div>
              ) : (
                teamMembersOnTicket.map(member => {
                  const memberId = member.additional_user_id!;
                  const agent = availableAgents.find(a => a.user_id === memberId);
                  const memberName = agent
                    ? `${agent.first_name || ''} ${agent.last_name || ''}`.trim() || t('properties.unnamedUser')
                    : memberId;

                  return (
                    <label key={memberId} className="flex items-center gap-2 text-sm">
                    <Checkbox
                      id={`${id}-team-member-${memberId}`}
                      checked={selectedTeamMemberIds.includes(memberId)}
                      onChange={() => {
                        setSelectedTeamMemberIds(prev =>
                          prev.includes(memberId)
                            ? prev.filter(idValue => idValue !== memberId)
                            : [...prev, memberId]
                        );
                      }}
                    />
                    <span>{memberName}</span>
                  </label>
                );
                })
              )}
            </div>
          )}
        </DialogContent>
      </Dialog>
      );
      })()}
    </>
  );
};

export default TicketProperties;
