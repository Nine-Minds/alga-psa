'use client';

/* eslint-disable custom-rules/no-feature-to-feature-imports -- Client portal ticket lists intentionally compose ticket feature components/actions for customer support navigation. */

import { useEffect, useState, useCallback, useMemo } from 'react';
import toast from 'react-hot-toast';
import {
  getErrorMessage,
  handleError,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import { useSearchParams, useRouter } from 'next/navigation';
import Link from 'next/link';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import Spinner from '@alga-psa/ui/components/Spinner';
import { format } from 'date-fns';
import { getClientTickets, isInClientContactGroup, updateTicketStatus, getClientPortalTicketStatuses } from '@alga-psa/client-portal/actions';
import { getTicketStatuses } from '@alga-psa/reference-data/actions';
import { getAllPriorities } from '@alga-psa/reference-data/actions';
import { getTicketCategories } from '@alga-psa/tickets/actions/ticketCategoryActions';
import { matchesStandardCategoryFilter, standardCategoryFilterOptions } from '@alga-psa/shared/lib/tickets/standardCategoryFilterOptions';
import { ColumnDefinition } from '@alga-psa/types';
import { ITicketCategory, TicketResponseState } from '@alga-psa/types';
import type { ClientTicketListResponse } from '../../lib/clientTicketProjection';
import type { IStatus } from '@alga-psa/types';
import { ResponseStateBadge } from '@alga-psa/ui/components';
import { getTicketingDisplaySettings } from '@alga-psa/tickets/actions/ticketDisplaySettings';
import { Button } from '@alga-psa/ui/components/Button';
import { CreateButton } from '@alga-psa/ui/components/CreateButton';
import { Tooltip } from '@alga-psa/ui/components/Tooltip';
import UserAvatar from '@alga-psa/ui/components/UserAvatar';
import TeamAvatar from '@alga-psa/ui/components/TeamAvatar';
import type { SelectOption } from '@alga-psa/ui/components/CustomSelect';
import { ChevronDown, Users } from 'lucide-react';
import { ConfirmationDialog } from '@alga-psa/ui/components/ConfirmationDialog';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { ClientAddTicket } from './ClientAddTicket';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import {
  ListCard,
  ListCardBody,
  ListPage,
  ListPageHeading,
  ListToolbarSurface,
} from '@alga-psa/ui/components/ListToolbar';
import { getTeamAvatarUrlsBatchAction } from '@alga-psa/teams/actions';
import {
  buildTicketStatusFilterOptions,
  TICKET_STATUS_FILTER_ALL,
  TICKET_STATUS_FILTER_CLOSED,
  TICKET_STATUS_FILTER_OPEN,
  type TicketStatusFilterOption,
  statusPillHue,
  formatDuePrimary,
  daysUntil,
  formatCategoryLabel,
} from '@alga-psa/tickets/lib';
import { buildTicketSearchPredicate } from './ticketSearchPredicate';
import { ListFilterToolbar } from '@alga-psa/ui/components/ListFilterToolbar';
import { selectFilter, toggleFilter } from '@alga-psa/ui/components/ListFilters';
import { Badge } from '@alga-psa/ui/components/Badge';
import { useListController } from '@alga-psa/ui/hooks/useListController';
import { splitTicketCategories, ticketCategoryFilter } from '@alga-psa/tickets/components/ticketCategoryFilter';

const isReturnedActionError = (value: unknown) =>
  isActionMessageError(value) || isActionPermissionError(value);

export function TicketList() {
  const { t } = useTranslation('features/tickets');
  const { t: tPortal } = useTranslation('client-portal');
  const searchParams = useSearchParams();
  const router = useRouter();
  const [tickets, setTickets] = useState<ClientTicketListResponse[]>([]);
  const [loading, setLoading] = useState(true);
  const [rawStatusOptions, setRawStatusOptions] = useState<TicketStatusFilterOption[]>([]);
  const [boardStatusOptions, setBoardStatusOptions] = useState<Record<string, SelectOption[]>>({});
  const [priorities, setPriorities] = useState<{ value: string; label: string }[]>([]);
  const [categories, setCategories] = useState<ITicketCategory[]>([]);
  // R9 alias map alongside `categories` (another board's copy of a standard category → the kept
  // representative), so a ticket's own board-specific category id still resolves to a label.
  const [categoryAliases, setCategoryAliases] = useState<Record<string, string>>({});
  const [retainedCategoryAliases, setRetainedCategoryAliases] = useState<Record<string, string>>({});
  // Offered only to someone who is in a contact group.
  const [canFilterByGroup, setCanFilterByGroup] = useState(false);
  const [isAddTicketOpen, setIsAddTicketOpen] = useState(false);
  const [ticketToUpdateStatus, setTicketToUpdateStatus] = useState<{
    ticketId: string;
    newStatus: string;
    currentStatus: string;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [teamAvatarUrls, setTeamAvatarUrls] = useState<Record<string, string | null>>({});
  const [responseStateTrackingEnabled, setResponseStateTrackingEnabled] = useState<boolean>(true);

  // Load response state tracking setting
  useEffect(() => {
    getTicketingDisplaySettings()
      .then((s) => setResponseStateTrackingEnabled(s?.responseStateTrackingEnabled ?? true))
      .catch(() => {});
  }, []);

  useEffect(() => {
    isInClientContactGroup()
      .then((result) => setCanFilterByGroup(result === true))
      .catch(() => {});
  }, []);

  // Fetch team avatar URLs when tickets change
  useEffect(() => {
    const fetchTeamAvatars = async () => {
      const teamIds = new Set<string>();
      tickets.forEach(ticket => {
        if (ticket.assigned_team_id) {
          teamIds.add(ticket.assigned_team_id);
        }
      });
      if (teamIds.size === 0) return;
      const tenant = tickets[0]?.tenant;
      if (!tenant) return;
      try {
        const result = await getTeamAvatarUrlsBatchAction(Array.from(teamIds), tenant);
        const urls: Record<string, string | null> = {};
        if (result instanceof Map) {
          result.forEach((url, id) => { urls[id] = url; });
        } else {
          Object.entries(result).forEach(([id, url]) => { urls[id] = url as string | null; });
        }
        setTeamAvatarUrls(urls);
      } catch (error) {
        console.error('Failed to fetch team avatar URLs:', error);
      }
    };
    fetchTeamAvatars();
  }, [tickets]);

  // Load statuses, priorities, and categories
  useEffect(() => {
    const loadOptions = async () => {
      try {
        const [statuses, priorities, categories] = await Promise.all([
          getTicketStatuses() as Promise<IStatus[]>,
          getAllPriorities('ticket'),
          getTicketCategories()
        ]);

        if (isReturnedActionError(categories)) {
          setError(getErrorMessage(categories));
          return;
        }

        setRawStatusOptions(
          statuses.map((status: IStatus): TicketStatusFilterOption => ({
            value: status.status_id!,
            label: status.name ?? "",
            className: status.is_closed ? 'bg-gray-200 text-gray-600' : undefined,
            statusName: status.name ?? '',
            boardId: status.board_id ?? null,
            isClosed: Boolean(status.is_closed),
          }))
        );

        setPriorities(priorities.map((priority: { priority_id: string; priority_name: string }) => ({
          value: priority.priority_id,
          label: priority.priority_name
        })));

        // R9: the portal filter spans boards, so a standard category is listed once; the alias
        // map lets a ticket's own board-specific category id still resolve to a label instead of
        // reporting "Unknown Category" once its row is de-duplicated out of the list.
        const dedupedCategories = standardCategoryFilterOptions(categories);
        setCategories(dedupedCategories.categories);
        setCategoryAliases(dedupedCategories.aliases);
        setRetainedCategoryAliases(dedupedCategories.retainedAliases);
      } catch (error) {
        console.error('Failed to load options:', error);
        setError(t('messages.filtersError', 'Failed to load filter options.'));
      }
    };

    loadOptions();
  }, []);

  useEffect(() => {
    let active = true;

    const loadBoardStatuses = async () => {
      const uniqueBoardIds = Array.from(
        new Set(
          tickets
            .map((ticket) => ticket.board_id)
            .filter((boardId): boardId is string => Boolean(boardId))
        )
      );

      if (uniqueBoardIds.length === 0) {
        setBoardStatusOptions({});
        return;
      }

      try {
        const boardStatusEntries = await Promise.all(
          uniqueBoardIds.map(async (boardId) => {
            const statuses = await getClientPortalTicketStatuses(boardId);
            if (isActionMessageError(statuses) || isActionPermissionError(statuses)) {
              throw new Error(getErrorMessage(statuses));
            }
            return [
              boardId,
              statuses.map((status: IStatus): SelectOption => ({
                value: status.status_id!,
                label: status.name ?? '',
                className: status.is_closed ? 'bg-gray-200 text-gray-600' : undefined,
              })),
            ] as const;
          })
        );

        if (!active) {
          return;
        }

        setBoardStatusOptions(Object.fromEntries(boardStatusEntries));
      } catch (error) {
        console.error('Failed to load board-scoped client portal statuses:', error);
        if (active) {
          setBoardStatusOptions({});
        }
      }
    };

    loadBoardStatuses();

    return () => {
      active = false;
    };
  }, [tickets]);

  const statusOptions = useMemo(() => {
    const groupedOptions = buildTicketStatusFilterOptions(rawStatusOptions)
      .filter((option) =>
        option.value !== TICKET_STATUS_FILTER_ALL &&
        option.value !== TICKET_STATUS_FILTER_OPEN
      );

    return [
      { value: TICKET_STATUS_FILTER_ALL, label: t('filters.allStatuses') },
      { value: TICKET_STATUS_FILTER_OPEN, label: t('filters.allOpen') },
      { value: TICKET_STATUS_FILTER_CLOSED, label: t('filters.allClosed') },
      ...groupedOptions,
    ] as Array<{ value: string; label: string }>;
  }, [rawStatusOptions, t]);

  // Authoritative status_id → is_closed, so the status pill colors green from
  // the status definition (consistent per status) rather than the per-ticket
  // is_closed flag, which can drift so two tickets sharing a status differ.
  // Falls back to the record flag only when the status isn't in the list.
  const statusClosedById = useMemo(
    () => new Map(rawStatusOptions.map((o) => [o.value, !!o.isClosed])),
    [rawStatusOptions]
  );

  const passesClientFilters = useCallback(
    (
      ticket: ClientTicketListResponse,
      values: {
        response?: string;
        priority?: string;
        myGroups?: boolean;
        category?: readonly string[];
      }
    ) => {
      if (values.response && values.response !== 'all' && (ticket.response_state ?? 'none') !== values.response) return false;
      if (values.priority && values.priority !== 'all' && ticket.priority_id !== values.priority) return false;
      if (values.myGroups && !ticket.shared_with_my_groups) return false;

      // R9: both a saved selection and a ticket may hold another board's copy.
      const ids = [ticket.category_id, ticket.subcategory_id].filter(Boolean) as string[];
      const inCategory = (id: string) => (id === 'no-category'
        ? ids.length === 0
        : ids.some((ticketId) => matchesStandardCategoryFilter(ticketId, [id], categoryAliases, retainedCategoryAliases)));
      const { included, excluded } = splitTicketCategories(values.category);
      if (included.length > 0 && !included.some(inCategory)) return false;
      if (excluded.some(inCategory)) return false;

      return true;
    },
    [categoryAliases, retainedCategoryAliases]
  );

  const searchPredicateCache = useMemo(
    () => ({
      key: '',
      predicate: null as ReturnType<typeof buildTicketSearchPredicate> | null,
    }),
    [tickets, categoryAliases, retainedCategoryAliases]
  );

  // The server answers for the status, everything else narrows what it sent.
  const list = useListController({
    id: 'client-portal-tickets',
    search: { placeholder: t('filters.search') },
    filters: [
      selectFilter({
        key: 'status',
        name: t('fields.status'),
        all: TICKET_STATUS_FILTER_ALL,
        optionsLoadLater: true,
        options: statusOptions,
      }),
      ...(responseStateTrackingEnabled ? [selectFilter({
        key: 'response',
        name: t('filters.responseStatus', 'Response status'),
        all: 'all',
        options: [
          { value: 'all', label: t('filters.allResponseStatuses', 'All response statuses') },
          { value: 'awaiting_client', label: t('responseState.awaitingYourResponse', 'Awaiting your response') },
          { value: 'awaiting_internal', label: t('responseState.awaitingSupportResponse', 'Awaiting support response') },
          { value: 'none', label: t('responseState.none', 'No response state') },
        ],
      })] : []),
      selectFilter({
        key: 'priority',
        name: t('fields.priority'),
        all: 'all',
        optionsLoadLater: true,
        options: [{ value: 'all', label: t('filters.allPriorities') }, ...priorities],
      }),
      ...(canFilterByGroup ? [toggleFilter({ key: 'myGroups', name: t('filters.sharedWithMyGroups', 'Shared with my groups') })] : []),
      ticketCategoryFilter({
        key: 'category',
        name: t('fields.category'),
        noCategory: t('categoryPicker.noCategory', 'No category'),
        categories,
      }),
    ],
    rows: tickets,
    match: (ticket, { search, values }) => {
      if (!passesClientFilters(ticket, values)) return false;

      if (!search.trim()) return true;
      const cacheKey = JSON.stringify([
        search,
        values.response ?? 'all',
        values.priority ?? 'all',
        Boolean(values.myGroups),
        values.category ?? [],
      ]);
      if (searchPredicateCache.key !== cacheKey || !searchPredicateCache.predicate) {
        const visibleTickets = tickets.filter((row) => passesClientFilters(row, values));
        searchPredicateCache.key = cacheKey;
        searchPredicateCache.predicate = buildTicketSearchPredicate(search, visibleTickets);
      }
      return searchPredicateCache.predicate(ticket);
    },
  });
  const selectedStatus = list.query.values.status;

  const loadTickets = useCallback(async () => {
    setLoading(true);
    try {
      const result = await getClientTickets(selectedStatus);
      if (isReturnedActionError(result)) {
        setTickets([]);
        setError(getErrorMessage(result));
        setLoading(false);
        return;
      }

      // The newest first.
      setTickets([...result].sort((a, b) => (b.entered_at ?? '').localeCompare(a.entered_at ?? '')));
      setError(null);
    } catch (error) {
      console.error('Failed to load tickets:', error);
      setError(t('messages.loadingError', 'Failed to load tickets. Please try again.'));
    }
    setLoading(false);
  }, [selectedStatus, t]);

  // Load tickets on initial mount and when the status changes
  useEffect(() => {
    loadTickets();
  }, [loadTickets]);

  // Handle deep link - navigate to ticket page from URL parameter
  useEffect(() => {
    const ticketParam = searchParams?.get('ticket') ?? null;
    if (ticketParam && tickets.length > 0) {
      // Find ticket by ticket_id (UUID)
      const ticket = tickets.find(t => t.ticket_id === ticketParam);
      if (ticket && ticket.ticket_id) {
        // Navigate to the dedicated ticket page
        router.push(`/client-portal/tickets/${ticket.ticket_id}`);
      }
    }
  }, [searchParams, tickets, router]);

  const handleStatusChange = useCallback(async () => {
    if (!ticketToUpdateStatus) return;

    const { ticketId, newStatus } = ticketToUpdateStatus;
    const newStatusLabel = rawStatusOptions.find(s => s.value === newStatus)?.label || t('status.unknown', { defaultValue: 'Unknown status' });

    try {
      const result = await updateTicketStatus(ticketId, newStatus);
      if (isReturnedActionError(result)) {
        handleError(result, getErrorMessage(result));
        return;
      }

      toast.success(t('messages.statusUpdateSuccess', 'Ticket status successfully updated to "{{status}}".', { status: newStatusLabel }));

      // Refresh tickets by calling loadTickets
      loadTickets(); 
    } catch (error) {
      handleError(error, t('messages.statusUpdateError', 'Failed to update ticket status'));
    } finally {
      setTicketToUpdateStatus(null);
    }
  }, [ticketToUpdateStatus, loadTickets, rawStatusOptions]);

  const columns: ColumnDefinition<ClientTicketListResponse>[] = [
    // Ticket — the hero cell: bold title with the mono ticket number and
    // category folded underneath (mirrors the MSP Refined List design).
    {
      title: t('fields.title'),
      dataIndex: 'title',
      kind: 'name',
      render: (value: string, record: ClientTicketListResponse) => {
        const hasCategory = !!(record.category_id || record.subcategory_id);
        const categoryLabel = hasCategory ? formatCategoryLabel(record, categories, categoryAliases) : null;
        return (
          <div className="flex flex-col gap-title overflow-hidden">
            <Link
              href={`/client-portal/tickets/${record.ticket_id}`}
              className="block truncate font-semibold text-[rgb(var(--color-text-900))] hover:text-[rgb(var(--color-secondary-600))]"
              onClick={(e) => e.stopPropagation()}
            >
              {value}
            </Link>
            <div className="flex items-center gap-toolbar overflow-hidden text-[11px] leading-tight text-[rgb(var(--color-text-500))]">
              <Link
                href={`/client-portal/tickets/${record.ticket_id}`}
                className="shrink-0 font-identifier text-[11px] text-[rgb(var(--color-text-400))] hover:text-[rgb(var(--color-secondary-600))]"
                onClick={(e) => e.stopPropagation()}
              >
                {record.ticket_number}
              </Link>
              {record.source_ticket_number && <span className="font-identifier">· {record.source_ticket_number}</span>}
              {categoryLabel && (
                <>
                  <span className="text-[rgb(var(--color-text-300))]">·</span>
                  <span className="truncate">{categoryLabel}</span>
                </>
              )}
              {record.contact_group_name && (
                <span className="chip-primary inline-flex min-w-0 items-center gap-label rounded-full px-line py-title">
                  <Users className="h-3 w-3 shrink-0" aria-hidden="true" />
                  <span className="truncate">{t('contactGroup.sharedWithGroup', { defaultValue: 'Shared with {{group}}', group: record.contact_group_name })}</span>
                </span>
              )}
            </div>
          </div>
        );
      },
    },
    {
      title: t('fields.status'),
      dataIndex: 'status_name',
      kind: 'status',
      keep: 1,
      render: (value: string, record: ClientTicketListResponse) => {
        // Get response_state from the record (F026-F030)
        const responseState = record.response_state as TicketResponseState | undefined;
        const closed =
          record.status_id && statusClosedById.has(record.status_id)
            ? !!statusClosedById.get(record.status_id)
            : ((record as { is_closed?: boolean }).is_closed ?? false);
        const hue = statusPillHue(value || '', closed);
        return (
          <div className="flex items-center gap-toolbar">
            <DropdownMenu.Root>
              <DropdownMenu.Trigger asChild>
                <button
                  id="change-ticket-status-button"
                  type="button"
                  className="inline-flex min-w-0 items-center gap-toolbar rounded-full border px-inset-x py-fact text-xs font-medium text-[rgb(var(--color-text-700))] cursor-pointer"
                  style={{ backgroundColor: `rgb(${hue} / 0.14)`, borderColor: `rgb(${hue} / 0.30)` }}
                  onClick={(e) => e.stopPropagation()}
                >
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ backgroundColor: `rgb(${hue})` }} />
                  <span className="overflow-hidden text-ellipsis">{value || t('fields.noStatus', { defaultValue: 'No status' })}</span>
                  <ChevronDown className="h-3 w-3 shrink-0 text-[rgb(var(--color-text-400))]" />
                </button>
              </DropdownMenu.Trigger>

              <DropdownMenu.Content
                className="w-48 rounded-md bg-white shadow-lg ring-1 ring-black ring-opacity-5 focus:outline-none z-50"
              >
                {(record.board_id ? (boardStatusOptions[record.board_id] ?? []) : [])
                  .map((status) => (
                    <DropdownMenu.Item
                      key={status.value}
                      className="px-tile-x py-list-row text-sm hover:bg-gray-100 cursor-pointer outline-none"
                      onSelect={() => {
                        if (record.status_id !== status.value) {
                          setTicketToUpdateStatus({
                            ticketId: record.ticket_id!,
                            newStatus: status.value,
                            currentStatus: record.status_name || ''
                          });
                        }
                      }}
                    >
                      {status.label}
                    </DropdownMenu.Item>
                  ))}
              </DropdownMenu.Content>
            </DropdownMenu.Root>
            {responseStateTrackingEnabled && responseState && (
              <ResponseStateBadge
                responseState={responseState}
                isClientPortal={true}
                size="sm"
                className="ml-auto shrink-0"
                labels={{
                  awaitingClient: t('responseState.awaitingYourResponse', 'Awaiting your response'),
                  awaitingInternal: t('responseState.awaitingSupportResponse', 'Awaiting support response'),
                  awaitingClientTooltip: t('responseState.awaitingYourResponseTooltip', 'Support is waiting for your response'),
                  awaitingInternalTooltip: t('responseState.awaitingSupportResponseTooltip', 'Your response has been received. Support will respond soon.'),
                }}
              />
            )}
          </div>
        );
      },
    },
    {
      title: t('fields.priority'),
      dataIndex: 'priority_name',
      kind: 'status',
      keep: 5,
      render: (value: string, record: ClientTicketListResponse) => (
        <div className="flex items-center gap-toolbar">
          <span
            className="h-3.5 w-[3px] shrink-0 rounded-full"
            style={{ backgroundColor: record.priority_color || '#94a3b8' }}
          />
          <span className="font-medium text-[rgb(var(--color-text-700))]">{value || t('fields.noPriority', { defaultValue: 'No priority' })}</span>
        </div>
      ),
    },
    {
      // Two-line due cell: smart primary label + a relative "in N days" hint,
      // colored for overdue/soon urgency. (No SLA line — clients don't see SLA.)
      title: t('fields.dueDate', 'Due date'),
      dataIndex: 'due_date',
      kind: 'date',
      keep: 4,
      render: (value: string | null) => {
        if (!value) {
          return <span className="text-sm text-[rgb(var(--color-text-400))]">{t('fields.noDueDate', { defaultValue: 'No due date' })}</span>;
        }

        const now = new Date();
        const dueDate = new Date(value);
        const hoursUntilDue = (dueDate.getTime() - now.getTime()) / (1000 * 60 * 60);

        let primaryClass = 'text-[rgb(var(--color-text-700))]';
        if (hoursUntilDue < 0) primaryClass = 'text-red-600 dark:text-red-400';
        else if (hoursUntilDue <= 24) primaryClass = 'text-orange-600 dark:text-orange-400';

        const d = daysUntil(dueDate, now);
        const secondary = d >= 2 ? t('fields.dueInDays', { defaultValue: 'in {{count}} days', count: d }) : null;

        return (
          <div className="flex flex-col leading-tight">
            <span className={`text-sm font-medium ${primaryClass}`}>{formatDuePrimary(dueDate, now)}</span>
            {secondary && <span className="text-[11px] text-[rgb(var(--color-text-400))]">{secondary}</span>}
          </div>
        );
      },
    },
    {
      title: t('fields.assignedTo'),
      dataIndex: 'assigned_to_name',
      kind: 'person',
      keep: 3,
      render: (value: string | null, record: ClientTicketListResponse) => {
        const additionalCount = record.additional_agent_count || 0;
        const additionalAgents = record.additional_agents || [];
        return (
          <div className="text-sm text-[rgb(var(--color-text-700))] flex items-center gap-toolbar">
            {value ? (
              <UserAvatar
                userId={value}
                userName={value}
                avatarUrl={record.assigned_to_avatar_url ?? null}
                size="xs"
              />
            ) : (
              <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-dashed border-[rgb(var(--color-border-400))] text-xs text-[rgb(var(--color-text-400))]">
                +
              </span>
            )}
            <span className="truncate">{value || t('filters.unassigned', { defaultValue: 'Unassigned' })}</span>
            {record.assigned_team_id && record.assigned_team_name && (
              <Tooltip content={record.assigned_team_name}>
                <span className="inline-flex items-center cursor-help">
                  <TeamAvatar
                    teamId={record.assigned_team_id}
                    teamName={record.assigned_team_name}
                    avatarUrl={teamAvatarUrls[record.assigned_team_id] ?? null}
                    size="xs"
                  />
                </span>
              </Tooltip>
            )}
            {additionalCount > 0 && (
              <Tooltip
                content={
                  <div className="text-xs space-y-fact">
                    <div className="font-medium text-gray-300 mb-label">{t('info.additionalAgentsTooltip', { defaultValue: 'Additional agents:' })}</div>
                    {additionalAgents.map((agent, i) => (
                      <div key={i} className="flex items-center gap-toolbar">
                        <UserAvatar
                          userId={agent.name}
                          userName={agent.name}
                          avatarUrl={agent.avatar_url ?? null}
                          size="xs"
                        />
                        <span>{agent.name}</span>
                      </div>
                    ))}
                  </div>
                }
              >
                <Badge
                  className="cursor-help border-transparent"
                  style={{
                    color: 'rgb(var(--color-primary-500))',
                    backgroundColor: 'rgb(var(--color-primary-50))'
                  }}
                >
                  +{additionalCount}
                </Badge>
              </Tooltip>
            )}
          </div>
        );
      },
    },
    {
      title: t('fields.updatedAt'),
      dataIndex: 'updated_at',
      kind: 'date',
      keep: 2,
      render: (value: string | null) => (
        <div className="text-sm text-[rgb(var(--color-text-500))]">
          {value ? format(new Date(value), 'MMM d, yyyy h:mm a') : '-'}
        </div>
      ),
    },
  ];

  if (error) {
    return (
      <div className="bg-destructive/10 border border-destructive/30 rounded-lg p-tile">
        <p className="text-destructive">{error}</p>
      </div>
    );
  }

  return (
    <ListPage edge="shell">
      <ListPageHeading
        title={tPortal('nav.tickets', { defaultValue: 'Tickets' })}
        actions={
          <CreateButton id="create-ticket-button" onClick={() => setIsAddTicketOpen(true)} label={t('createButton')} />
        }
      />
      <ListCard>
        <ListToolbarSurface>
          <ListFilterToolbar controller={list} />
        </ListToolbarSurface>
        <ListCardBody>
          {loading ? (
            <div className="flex justify-center items-center h-32">
              <Spinner size="sm" />
            </div>
          ) : (
            <div className="w-full overflow-x-auto">
              <div className="min-w-full">
                <DataTable
                  id="client-portal-tickets-table"
                  data={list.rows}
                  columns={columns}
                  pagination={true}
                  {...list.paging}
                  rowClassName={() => ""}
                />
              </div>
            </div>
          )}
        </ListCardBody>
      </ListCard>

      <ClientAddTicket 
        open={isAddTicketOpen} 
        onOpenChange={setIsAddTicketOpen}
        onTicketAdded={loadTickets}
      />

      <ConfirmationDialog
        isOpen={!!ticketToUpdateStatus}
        onClose={() => setTicketToUpdateStatus(null)}
        onConfirm={handleStatusChange}
        title={t('statusChange.title', { defaultValue: 'Update ticket status' })}
        message={t('statusChange.message', {
          defaultValue: 'Are you sure you want to change the status from "{{from}}" to "{{to}}"?',
          from: ticketToUpdateStatus?.currentStatus,
          to: rawStatusOptions.find(s => s.value === ticketToUpdateStatus?.newStatus)?.label,
        })}
        confirmLabel={t('actions.update', { defaultValue: 'Update' })}
        cancelLabel={t('actions.cancel', { defaultValue: 'Cancel' })}
      />
    </ListPage>
  );
}
