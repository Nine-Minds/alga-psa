'use client';

import React, { useEffect } from 'react';
import { UserCheck } from 'lucide-react';
import {
  TICKET_ASSIGNEE_ME,
  type IBoard,
  type IContact,
  type ITag,
  type ITeam,
  type ITicketCategory,
  type ITicketListFilters,
} from '@alga-psa/types';
import { getTeamAvatarUrlsBatchAction } from '@alga-psa/teams/actions';
import { getUserAvatarUrlsBatchAction } from '@alga-psa/user-composition/actions';
import type { ClientPickerStatusFilter, ClientPickerTypeFilter } from '@alga-psa/ui/components/AsyncClientPicker';
import { ContactPicker } from '@alga-psa/ui/components/ContactPicker';
import CustomSelect, { type SelectOption } from '@alga-psa/ui/components/CustomSelect';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import {
  assigneeFilter,
  joinAssignees,
  splitAssignees,
  type ListFilter,
  type ListFilterControlProps,
  linkFilter,
} from '@alga-psa/ui/components/ListFilters';
import type { MultiUserAndTeamPickerUser } from '@alga-psa/ui/components/MultiUserAndTeamPicker';
import { TagFilter } from '@alga-psa/ui/components/tags/TagFilter';
import { PrioritySelect } from '@alga-psa/ui/components/tickets/PrioritySelect';
import type { ClientNames } from '@alga-psa/ui/hooks/useClientNames';
import { useFormatters, useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { sameListValue } from '@alga-psa/ui/lib/listAddress';
import { searchClientsForPicker } from '../actions/clientLookupActions';
import { buildBoardSelectionFilterUpdate } from '../lib/boardTabs';
import { seatResponsibilityLabel } from '../lib/seatResponsibilityLabel';
import { contactFilterUpdateForClientChange } from '../lib/ticketFilterUtils';
import { getSeatResponsibilityFilter, setSeatResponsibilityFilter } from '../lib/ticketSeatResponsibilityFilter';
import { isTicketStatusOpenFilter, TICKET_STATUS_FILTER_OPEN, type TicketStatusFilterOption } from '../lib/ticketStatusFilter';
import {
  contactGroupChipLabel,
  getWhereTagSelection,
  locationFilterLabel,
  setWhereTagSelection,
  whereFilterChips,
  whereFiltersFor,
  type WhereContactGroupOption,
  type WhereFilterDescriptor,
  type WhereLocationOption,
  type WhereSelection,
} from '../lib/ticketWhereFilters';
import { BoardFilterPicker, NO_BOARD_VALUE } from './BoardFilterPicker';
import { CategoryPicker } from './CategoryPicker';
import { WhereClientFilter } from './WhereClientFilter';
import { WhereContactGroupFilter } from './WhereContactGroupFilter';
import { WhereLocationFilter } from './WhereLocationFilter';
import { WhereTagFilter } from './WhereTagFilter';

type Filters = Partial<ITicketListFilters>;

/**
 * A filter of the ticket list. The list keeps its filters in one `ITicketListFilters` object, which
 * saved views, board tabs and the page address share, so each filter also says where its value is.
 */
export interface TicketListFilter<V = any> extends ListFilter<string, V> {
  read: (filters: Filters) => V;
  /** What to change in `filters`, with what the value does to other filters. */
  write: (value: V, filters: Filters) => Filters;
}

/** `chips` is enough for a filter with several values; `parse` is for an address the list writes itself. */
function ticketFilter<V>(
  filter: Omit<TicketListFilter<V>, 'parse' | 'serialize' | 'valueText'> & Partial<Pick<TicketListFilter<V>, 'valueText'>>,
): TicketListFilter<V> {
  return {
    parse: () => undefined,
    serialize: (value) => [JSON.stringify(value)],
    valueText: (value, text) => (filter.chips?.(value, text) ?? []).map((chip) => chip.label).join(', '),
    ...filter,
  };
}

/** The values of the filters, as `useListController` takes them. */
export const ticketFilterValues = (filters: readonly TicketListFilter[], current: Filters): Record<string, unknown> =>
  Object.fromEntries(filters.map((filter) => [filter.key, filter.read(current)]));

/** What to change in `current` so that the filters have these values. Empty when they have them. */
export function ticketFilterUpdate(filters: readonly TicketListFilter[], current: Filters, values: Readonly<Record<string, unknown>>): Filters {
  return filters.reduce<Filters>((update, filter) => {
    const value = values[filter.key];
    return sameListValue(filter, value, filter.read(current)) ? update : { ...update, ...filter.write(value, { ...current, ...update }) };
  }, {});
}

/** Every filter as the list starts, also one that is not offered now, and `where` conditions that have no control. */
export const ticketFilterReset = (filters: readonly TicketListFilter[], current: Filters): Filters => ({
  ...filters.reduce<Filters>((update, filter) => ({ ...update, ...filter.write(filter.defaultValue, { ...current, ...update }) }), {}),
  slaStatusFilter: undefined,
  where: undefined,
});

const NO_IDS: string[] = [];

/** The chosen ids, or the one id that older links have instead. */
export const chosenIds = (ids: string[] | undefined, olderId?: string | null): string[] =>
  ids && ids.length > 0 ? ids : olderId ? [olderId] : NO_IDS;

const orUndefined = (ids: string[]) => (ids.length > 0 ? ids : undefined);

interface ShownAndLeftOut {
  include: string[];
  exclude: string[];
}

/** Records to show and records to leave out, in one filter. */
function shownAndLeftOutFilter({ nameOf, ...filter }: Pick<TicketListFilter<ShownAndLeftOut>, 'key' | 'name' | 'texts' | 'render' | 'read' | 'write'> & {
  nameOf: (id: string) => string;
}) {
  return ticketFilter<ShownAndLeftOut>({
    ...filter,
    defaultValue: { include: [], exclude: [] },
    chips: ({ include, exclude }) => [
      ...include.map((id) => ({
        key: id,
        label: `${filter.name}: ${nameOf(id)}`,
        without: { include: include.filter((other) => other !== id), exclude },
      })),
      ...exclude.map((id) => ({
        key: `not-${id}`,
        label: `${filter.name} ≠ ${nameOf(id)}`,
        without: { include, exclude: exclude.filter((other) => other !== id) },
      })),
    ],
  });
}

const optionText = ({ label, textValue, value }: SelectOption) => (typeof label === 'string' ? label : textValue ?? value);

/** One value from a few. The control always shows a value, also the one that filters nothing. */
function choiceFilter({ automationId, options, placeholder, defaultValue = 'all', ...filter }: Pick<TicketListFilter<string>, 'key' | 'name' | 'linkOnly' | 'read' | 'write'> & {
  automationId: string;
  options: SelectOption[];
  placeholder: string;
  defaultValue?: string;
}) {
  return ticketFilter<string>({
    ...filter,
    defaultValue,
    valueText: (value) => {
      const option = options.find((candidate) => candidate.value === value);
      return option ? optionText(option) : value;
    },
    texts: options.map(optionText),
    render: ({ value, onChange }) => (
      <CustomSelect data-automation-id={automationId} options={options} value={value} onValueChange={onChange} placeholder={placeholder} />
    ),
  });
}

interface DueDate {
  mode: string;
  /** ISO time, for `before` and `after`; empty until one is picked. */
  date: string;
}

const takesDate = ({ mode }: DueDate) => mode === 'before' || mode === 'after';

function readDueDate(filters: Filters): DueDate {
  const mode = filters.dueDateFilter ?? 'all';
  return { mode, date: takesDate({ mode, date: '' }) ? filters.dueDateFrom || filters.dueDateTo || '' : '' };
}

/** The list of contacts is large, so the screen loads it only while this control is there. */
function ContactControl({ onShownChange, ...picker }: React.ComponentProps<typeof ContactPicker> & {
  onShownChange: (shown: boolean) => void;
}) {
  useEffect(() => {
    onShownChange(true);
    return () => onShownChange(false);
  }, [onShownChange]);
  return <ContactPicker {...picker} />;
}

/** The filters of the ticket list, each described once, in the order they stand in the row or the panel. */
export function useTicketListFilters({ id, filterValues, ...source }: {
  /** Prefix of the ids of the controls. */
  id: string;
  filterValues: Filters;
  boards: IBoard[];
  boardFilterState: NonNullable<ITicketListFilters['boardFilterState']>;
  onBoardFilterStateChange: (state: NonNullable<ITicketListFilters['boardFilterState']>) => void;
  /** Every status, for the check whether a new board has the chosen one. */
  statuses: TicketStatusFilterOption[];
  /** The statuses to offer now. */
  statusOptions: SelectOption[];
  priorities: SelectOption[];
  categories: ITicketCategory[];
  onAddCategory: () => void;
  tags: ITag[];
  users: MultiUserAndTeamPickerUser[];
  teams: ITeam[];
  contacts: IContact[];
  /** With one client chosen, only its contacts are offered. */
  contactsOfClientId: string | null;
  onContactsShownChange: (shown: boolean) => void;
  clientNames: ClientNames;
  clientStatus: ClientPickerStatusFilter;
  onClientStatusChange: (status: ClientPickerStatusFilter) => void;
  clientType: ClientPickerTypeFilter;
  onClientTypeChange: (type: ClientPickerTypeFilter) => void;
  contactTags: ITag[];
  clientTags: ITag[];
  locations: WhereLocationOption[];
  contactGroups: WhereContactGroupOption[];
  offersResponseState: boolean;
  offersSlaStatus: boolean;
  offersResponsibility: boolean;
}): TicketListFilter[] {
  const { t } = useTranslation('features/tickets');
  const { formatDate } = useFormatters();

  const whereFilter = (descriptor: WhereFilterDescriptor): TicketListFilter<WhereSelection | null> => {
    const { path, options } = descriptor;
    const name = t(descriptor.labelKey, descriptor.defaultLabel);
    const unknown = descriptor.unknownValue && t(descriptor.unknownValue.labelKey, descriptor.unknownValue.defaultLabel);
    const nameOf = (valueId: string): string | undefined => {
      if ('tags' in options) {
        return (options.tags === 'contact' ? source.contactTags : source.clientTags).find((tag) => tag.tag_id === valueId)?.tag_text;
      }
      if ('clients' in options) {
        // Still on its way: a neutral ellipsis, never the id. One that is gone is an "Unknown client".
        return source.clientNames.clients[valueId]?.client_name ?? (source.clientNames.unresolved.has(valueId) ? undefined : '…');
      }
      if ('contactGroups' in options) {
        const group = source.contactGroups.find((candidate) => candidate.group_id === valueId);
        return group && contactGroupChipLabel(group);
      }
      const location = source.locations.find((candidate) => candidate.location_id === valueId);
      return location && locationFilterLabel(location);
    };
    const control = ({ value: selection, onChange }: ListFilterControlProps<WhereSelection | null>) => {
      if ('tags' in options) {
        const definitions = options.tags === 'contact' ? source.contactTags : source.clientTags;
        return <WhereTagFilter id={`${id}-where-${options.tags}-tags`} label={name} definitions={definitions} selection={selection} onChange={onChange} />;
      }
      if ('clients' in options) {
        return (
          <WhereClientFilter
            id={`${id}-where-client`}
            searchClients={searchClientsForPicker}
            selection={selection}
            onChange={onChange}
            filterState={source.clientStatus}
            onFilterStateChange={source.onClientStatusChange}
            clientTypeFilter={source.clientType}
            onClientTypeFilterChange={source.onClientTypeChange}
          />
        );
      }
      if ('contactGroups' in options) {
        return (
          <WhereContactGroupFilter
            id={`${id}-where-contact-group`}
            label={name}
            options={source.contactGroups}
            selection={selection}
            onChange={onChange}
            unknownLabel={unknown!}
          />
        );
      }
      return <WhereLocationFilter id={`${id}-where-${options.locations}-location`} label={name} options={source.locations} selection={selection} onChange={onChange} />;
    };
    return ticketFilter<WhereSelection | null>({
      key: path.replace(/[._]/g, '-'),
      name,
      defaultValue: null,
      chips: (selection) => whereFilterChips(setWhereTagSelection(undefined, path, selection), (_row, valueId) => nameOf(valueId), () => name, [descriptor], () => unknown)
        .map((chip) => {
          const ids = selection!.ids.filter((other) => other !== chip.tagId);
          return { key: chip.tagId, label: chip.label, without: ids.length > 0 ? { ...selection!, ids } : null };
        }),
      texts: 'clients' in options
        ? [t('filters.allClients', 'All clients'), '00000000000000000000']
        : [t('filters.excludingLabel', { label: `${name}: 00`, defaultValue: 'Excluding {{label}}' })],
      render: control,
      read: (filters) => getWhereTagSelection(filters.where, path),
      write: (selection, filters) => ('clients' in options
        // A contact that the new choice of clients rules out goes in the same step.
        ? contactFilterUpdateForClientChange({
          currentWhere: filters.where,
          nextSelection: selection,
          currentContactId: filters.contactId,
          contactClientId: source.contacts.find((contact) => contact.contact_name_id === filters.contactId)?.client_id,
        })
        : { where: setWhereTagSelection(filters.where, path, selection) }),
    });
  };

  const boardName = t('fields.board', 'Board');
  const board = shownAndLeftOutFilter({
    key: 'board',
    name: boardName,
    nameOf: (boardId) => (boardId === NO_BOARD_VALUE
      ? t('boardPicker.noBoard', 'No board')
      : source.boards.find((candidate) => candidate.board_id === boardId)?.board_name ?? boardName),
    texts: [t('filters.board', 'Filter by board'), '00000000000000000000'],
    render: ({ value: { include, exclude }, onChange }) => (
      <BoardFilterPicker
        id={`${id}-board-picker`}
        boards={source.boards}
        selectedBoards={include}
        excludedBoards={exclude}
        onSelect={(selected, excluded) => onChange({ include: selected, exclude: excluded })}
        filterState={source.boardFilterState}
        onFilterStateChange={source.onBoardFilterStateChange}
        placeholder={t('filters.board', 'Filter by board')}
        multiSelect={true}
        showExclude={true}
        showReset={true}
        allowEmpty={true}
        className="text-sm"
      />
    ),
    read: ({ boardIds, boardId, excludeBoardIds }) => ({ include: chosenIds(boardIds, boardId), exclude: chosenIds(excludeBoardIds) }),
    write: ({ include, exclude }, filters) => buildBoardSelectionFilterUpdate({
      selectedBoards: include,
      excludedBoards: exclude,
      statusOptions: source.statuses,
      currentStatusId: filters.statusId,
    }),
  });

  const contactName = t('fields.contact', 'Contact');
  const contact = ticketFilter<string>({
    key: 'contact',
    name: contactName,
    defaultValue: '',
    valueText: (value) => source.contacts.find((candidate) => candidate.contact_name_id === value)?.full_name ?? contactName,
    texts: [t('dashboard.filters.allContacts', 'All contacts'), '00000000000000000000'],
    render: ({ value, onChange }) => (
      <ContactControl
        id="contact-picker"
        data-automation-id={`${id}-contact-picker`}
        contacts={source.contacts}
        value={value}
        onValueChange={onChange}
        // Belt to the braces of the scoped fetch: even a mid-flight
        // option list cannot offer another client's contact.
        clientId={source.contactsOfClientId ?? undefined}
        placeholder={t('dashboard.filters.allContacts', 'All contacts')}
        buttonWidth="full"
        className="text-sm"
        onShownChange={source.onContactsShownChange}
      />
    ),
    read: ({ contactId }) => contactId ?? '',
    write: (value) => ({ contactId: value || undefined }),
  });

  const assignedTo = t('fields.assignedTo', 'Assigned to');
  const allAssignees = t('dashboard.filters.allAssignees', 'All assignees');
  const me = t('filters.me', 'Me');
  const unassigned = t('filters.unassigned', 'Unassigned');
  const assigneePicker = assigneeFilter({
    key: 'assignee',
    name: allAssignees,
    unassigned,
    users: source.users,
    teams: source.teams,
    // "Me" is stored as the TICKET_ASSIGNEE_ME sentinel and resolved to the viewer only when the filter compiles to SQL.
    pinnedOptions: [{ value: TICKET_ASSIGNEE_ME, label: me, icon: <UserCheck className="w-4 h-4" /> }],
    showSearch: true,
    getUserAvatarUrlsBatch: getUserAvatarUrlsBatchAction,
    getTeamAvatarUrlsBatch: getTeamAvatarUrlsBatchAction,
  });
  const assigneeName = (value: string): string => {
    const { userIds: [userId], teamIds: [teamId] } = splitAssignees([value]);
    if (userId === TICKET_ASSIGNEE_ME) return me;
    if (userId) {
      const user = source.users.find((candidate) => candidate.user_id === userId);
      return `${user?.first_name ?? ''} ${user?.last_name ?? ''}`.trim() || assignedTo;
    }
    return teamId ? source.teams.find((team) => team.team_id === teamId)?.team_name ?? t('fields.team', 'Team') : unassigned;
  };
  const assignee: TicketListFilter<string[]> = {
    ...assigneePicker,
    name: assignedTo,
    chips: (value) => value.map((chosen) => ({ key: chosen, label: assigneeName(chosen), without: value.filter((other) => other !== chosen) })),
    render: (control) => assigneePicker.render({ ...control, id: `${id}-assignee-filter`, name: allAssignees }),
    read: ({ assignedToIds = [], assignedTeamIds = [], includeUnassigned = false }) =>
      joinAssignees({ userIds: assignedToIds, teamIds: assignedTeamIds, unassigned: includeUnassigned }),
    write: (value) => {
      const chosen = splitAssignees(value);
      return { assignedToIds: orUndefined(chosen.userIds), assignedTeamIds: orUndefined(chosen.teamIds), includeUnassigned: chosen.unassigned };
    },
  };

  const status = choiceFilter({
    key: 'status',
    name: t('fields.status', 'Status'),
    automationId: `${id}-status-select`,
    options: source.statusOptions,
    placeholder: t('dashboard.filters.selectStatus', 'Select status'),
    defaultValue: TICKET_STATUS_FILTER_OPEN,
    read: ({ statusId }) => statusId ?? TICKET_STATUS_FILTER_OPEN,
    write: (value) => ({ statusId: value, showOpenOnly: isTicketStatusOpenFilter(value) }),
  });

  const responseState = choiceFilter({
    key: 'responseState',
    name: t('fields.responseState', 'Response state'),
    automationId: `${id}-response-state-select`,
    options: [
      { value: 'all', label: t('dashboard.filters.allResponseStates', 'All response states') },
      { value: 'awaiting_client', label: t('responseState.awaitingClient', 'Awaiting client') },
      { value: 'awaiting_internal', label: t('responseState.awaitingInternal', 'Awaiting internal') },
      { value: 'none', label: t('dashboard.filters.noResponseState', 'No response state') },
    ],
    placeholder: t('dashboard.filters.responseState', 'Response state'),
    // Without the tracking a link can still set it. Its chip then says so.
    linkOnly: !source.offersResponseState,
    read: (filters) => filters.responseState ?? 'all',
    write: (value) => ({ responseState: value === 'all' ? undefined : value as ITicketListFilters['responseState'] }),
  });

  const priority = ticketFilter<string>({
    key: 'priority',
    name: t('fields.priority', 'Priority'),
    defaultValue: 'all',
    valueText: (value) => {
      const option = source.priorities.find((candidate) => candidate.value === value);
      return option ? optionText(option) : value;
    },
    // With room for the dot before the name.
    texts: source.priorities.map((option) => `${optionText(option)} 00`),
    render: ({ value, onChange }) => (
      <PrioritySelect
        id={`${id}-priority-select`}
        options={source.priorities}
        value={value}
        onValueChange={onChange}
        placeholder={t('filters.allPriorities', 'All priorities')}
      />
    ),
    read: ({ priorityId }) => priorityId ?? 'all',
    write: (value) => ({ priorityId: value }),
  });

  const dueDateOptions = (value: DueDate): Array<{ value: string; label: string }> => {
    const date = value.date ? formatDate(new Date(value.date), { dateStyle: 'medium' }) : '';
    return [
      { value: 'all', label: t('dashboard.filters.allDueDates', 'All due dates') },
      { value: 'overdue', label: t('dashboard.filters.overdue', 'Overdue') },
      { value: 'today', label: t('dashboard.filters.dueToday', 'Due today') },
      { value: 'upcoming', label: t('dashboard.filters.dueNext7Days', 'Due next 7 days') },
      { value: 'before', label: date && value.mode === 'before'
        ? t('dashboard.filters.beforeDateSelected', 'Before {{date}}', { date })
        : t('dashboard.filters.beforeDate', 'Before date...') },
      { value: 'after', label: date && value.mode === 'after'
        ? t('dashboard.filters.afterDateSelected', 'After {{date}}', { date })
        : t('dashboard.filters.afterDate', 'After date...') },
      { value: 'no_due_date', label: t('dashboard.filters.noDueDate', 'No due date') },
    ];
  };
  const dateIsShown = takesDate(readDueDate(filterValues));
  const dueDate = ticketFilter<DueDate>({
    key: 'dueDate',
    name: t('fields.dueDate', 'Due date'),
    defaultValue: { mode: 'all', date: '' },
    valueText: (value) => dueDateOptions(value).find((option) => option.value === value.mode)?.label ?? value.mode,
    // "Before" and "After" bring a second field into the control.
    texts: [...dueDateOptions({ mode: 'all', date: '' }).map((option) => option.label), ...(dateIsShown ? ['0'.repeat(36)] : [])],
    wholeText: dateIsShown,
    render: ({ value, onChange }) => (
      <div className="flex items-center gap-toolbar">
        <CustomSelect
          data-automation-id={`${id}-due-date-filter`}
          options={dueDateOptions(value)}
          value={value.mode}
          onValueChange={(mode) => onChange({ ...value, mode })}
          placeholder={t('dashboard.filters.dueDate', 'Due date')}
          containerClassName="min-w-0 flex-1"
        />
        {takesDate(value) && (
          <div className="w-36 shrink-0">
            <DatePicker
              id={`${id}-due-date-filter-value`}
              value={value.date ? new Date(value.date) : undefined}
              onChange={(date) => onChange({ ...value, date: date?.toISOString() ?? '' })}
              placeholder={t('dashboard.filters.pickDate', 'Pick date')}
            />
          </div>
        )}
      </div>
    ),
    read: readDueDate,
    write: ({ mode, date }) => ({
      dueDateFilter: mode === 'all' ? undefined : mode as ITicketListFilters['dueDateFilter'],
      dueDateFrom: mode === 'after' && date ? date : undefined,
      dueDateTo: mode === 'before' && date ? date : undefined,
    }),
  });

  const slaStatus = choiceFilter({
    key: 'slaStatus',
    name: t('fields.slaStatus', 'SLA status'),
    automationId: `${id}-sla-status-filter`,
    options: [
      { value: 'all', label: t('dashboard.filters.allSlaStatus', 'All SLA status') },
      { value: 'has_sla', label: t('dashboard.filters.hasSla', 'Has SLA') },
      { value: 'no_sla', label: t('dashboard.filters.noSla', 'No SLA') },
      { value: 'on_track', label: t('dashboard.filters.onTrack', 'On track') },
      { value: 'breached', label: t('dashboard.filters.breached', 'Breached') },
      { value: 'paused', label: t('dashboard.filters.paused', 'Paused') },
    ],
    placeholder: t('dashboard.filters.slaStatus', 'SLA status'),
    read: ({ slaStatusFilter }) => slaStatusFilter ?? 'all',
    write: (value) => ({ slaStatusFilter: value === 'all' ? undefined : value as ITicketListFilters['slaStatusFilter'] }),
  });

  const responsibility = choiceFilter({
    key: 'responsibility',
    name: t('dashboard.responsibility.filter', 'Responsibility'),
    automationId: `${id}-responsibility-filter`,
    options: [
      { value: 'all', label: t('dashboard.responsibility.all', 'All responsibility') },
      { value: 'client_it', label: seatResponsibilityLabel(t, 'client_it') },
      { value: 'msp', label: seatResponsibilityLabel(t, 'msp') },
    ],
    placeholder: t('dashboard.responsibility.filter', 'Responsibility'),
    read: ({ where }) => getSeatResponsibilityFilter(where) ?? 'all',
    write: (value, { where }) => ({ where: setSeatResponsibilityFilter(where, value === 'client_it' || value === 'msp' ? value : null) }),
  });

  const categoryName = t('fields.category', 'Category');
  const category = shownAndLeftOutFilter({
    key: 'category',
    name: categoryName,
    nameOf: (categoryId) => source.categories.find((candidate) => candidate.category_id === categoryId)?.category_name ?? categoryName,
    texts: [t('filters.category', 'Filter by category'), '00000000000000000000'],
    render: ({ value: { include, exclude }, onChange }) => (
      <CategoryPicker
        id={`${id}-category-picker`}
        categories={source.categories}
        selectedCategories={include}
        excludedCategories={exclude}
        onSelect={(selected, excluded) => onChange({ include: selected, exclude: excluded })}
        placeholder={t('filters.category', 'Filter by category')}
        multiSelect={true}
        showExclude={true}
        showReset={true}
        allowEmpty={true}
        className="text-sm"
        onAddNew={source.onAddCategory}
      />
    ),
    read: ({ categoryIds, categoryId, excludeCategoryIds }) => ({ include: chosenIds(categoryIds, categoryId), exclude: chosenIds(excludeCategoryIds) }),
    // The one category of an older link gives way to the list of them.
    write: ({ include, exclude }) => ({ categoryId: undefined, categoryIds: orUndefined(include), excludeCategoryIds: orUndefined(exclude) }),
  });

  const tags = ticketFilter<string[]>({
    key: 'tags',
    name: t('fields.tags', 'Tags'),
    defaultValue: [],
    chips: (value) => value.map((tag) => ({ key: tag, label: `#${tag}`, without: value.filter((other) => other !== tag) })),
    texts: ['0000000000000'],
    render: ({ value, onChange }) => (
      <TagFilter
        tags={source.tags}
        selectedTags={value}
        onToggleTag={(tag) => onChange(value.includes(tag) ? value.filter((other) => other !== tag) : [...value, tag])}
        onClearTags={() => onChange([])}
        triggerClassName="w-full justify-start"
      />
    ),
    read: (filters) => filters.tags ?? [],
    write: (value) => ({ tags: orUndefined(value) }),
  });

  // Set by a report link alone: its chip says so, and removing it (or Reset) shows the whole list.
  const reportLink: TicketListFilter<string> = {
    ...linkFilter({ key: 'reportLink', text: t('dashboard.stats.reportFilter', 'Report filter applied') }),
    read: (filters) => (filters.reportScope ? 'report' : ''),
    write: (value, filters) => (value
      ? { reportScope: filters.reportScope, reportWhere: filters.reportWhere }
      : { reportScope: undefined, reportWhere: undefined }),
  };

  return [
    reportLink,
    board,
    ...whereFiltersFor('primary').map(whereFilter),
    contact,
    assignee,
    status,
    responseState,
    priority,
    dueDate,
    ...(source.offersSlaStatus ? [slaStatus] : []),
    ...(source.offersResponsibility ? [responsibility] : []),
    category,
    tags,
    ...whereFiltersFor('secondary').map(whereFilter),
  ];
}
