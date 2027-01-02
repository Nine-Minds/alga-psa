'use client';

import React, { useState, useCallback, useEffect, useMemo, useRef } from 'react';
import { usePathname } from 'next/navigation';
import TicketingDashboard from './TicketingDashboard';
import { fetchTicketsWithPagination } from '../actions/optimizedTicketActions';
import { toast } from 'react-hot-toast';
import {
  handleError,
  isActionMessageError,
  isActionPermissionError,
} from '@alga-psa/ui/lib/errorHandling';
import {
  ITicketListItem,
  ITicketListFilters,
  ITicketListViewSummary,
  ITag,
  ITeam,
  type ListViewCollection,
  type ListViewSummary,
} from '@alga-psa/types';
import { IUser } from '@alga-psa/types';
import { IBoard } from '@alga-psa/types';
import type { TicketingDisplaySettings } from '../actions/ticketDisplaySettings';
import { useUserPreference } from '@alga-psa/user-composition/hooks';
import { useTranslation } from '@alga-psa/ui/lib/i18n/client';
import { useTicketFormOptions, type TicketFormOptions } from '../hooks/useTicketFormOptions';
import {
  isTicketStatusOpenFilter,
  shouldApplyOpenOnlyStatusFilter,
  TICKET_STATUS_FILTER_OPEN,
} from '../lib/ticketStatusFilter';
import {
  hasTicketViewFilterParams,
  shouldApplyBoardDefaultView,
  type BoardArrivalTrigger,
  TICKETS_LAST_ACTIVE_BOARD_SETTING,
  boardScopeWasCleared,
} from '../lib/boardTabs';
import { shouldWriteTicketListUrl, TICKET_LIST_PATHNAME } from '../lib/ticketListUrlSync';
import { foldLegacyClientId, normalizeAssignedToIds } from '../lib/ticketFilterUtils';
import { readTicketPopulationParams, writeTicketPopulationParams } from '@alga-psa/shared/lib/ticketQuery/ticketPopulation';
import type { TicketStats } from '@alga-psa/types';
import { decodeTicketWhere, encodeTicketWhere } from '../lib/ticketWhereUrl';
import { buildFocusedListFilters, createTicketListFocus, type TicketListFocus } from '../lib/ticketListFocus';
import type { ChangedKind } from '../lib/changedSinceLoad';
import {
  DEFAULT_TICKET_LIST_SORT_KEY,
  isTicketListSortKey,
} from '../lib/ticketListSort';
import {
  buildBoardArrivalFilters,
  resolveTicketViewSettings,
  sanitizeStoredTicketView,
  validateCapturedFilters,
  type ResolvedTicketViewSettings,
  type TicketViewSettings,
} from '../lib/ticketViewSettings';
import type { TicketFilterChangeOptions } from '../lib/ticketFilterChange';
import { LIST_VIEW_URL_PARAM, type TicketListViewFilters } from '@alga-psa/list-views';
import { useListViews } from '@alga-psa/list-views/hooks';
import {
  createTicketListViewAdapter,
  ticketListViewPresentation,
  type TicketListLiveState,
} from '../lib/ticketListViewAdapter';
import type { BoardIdentity, BoardListStats } from '../actions/board-actions/boardActions';
import type { WhereLocationOption } from './WhereLocationFilter';
import type { WhereContactGroupOption } from '../lib/ticketWhereFilters';
import type { TicketTemplatePermissions } from './templates/useTicketTemplatePermissions';
import type { TagPermissions } from '@alga-psa/tags/context';

const TICKETS_PAGE_SIZE_SETTING = 'tickets_list_page_size';

/** Key for the tenant layer in the just-saved-views map (boards use their id). */
const TENANT_VIEW_KEY = '__tenant__';

const ALLOWED_DUE_DATE_FILTERS = new Set(['all', 'overdue', 'upcoming', 'today', 'no_due_date', 'before', 'after', 'custom']);
const ALLOWED_RESPONSE_STATES = new Set(['all', 'awaiting_client', 'awaiting_internal', 'none']);
const ALLOWED_SLA_STATUS_FILTERS = new Set(['all', 'has_sla', 'no_sla', 'on_track', 'breached', 'paused']);
const ALLOWED_BOARD_FILTER_STATES = new Set(['active', 'inactive', 'all']);
const ALLOWED_BUNDLE_VIEWS = new Set(['bundled', 'individual']);

/** Selected boards, honouring the legacy single `boardId` field when no array is set. */
function boardScopeOf(filters: Partial<ITicketListFilters>): string[] {
  if (filters.boardIds && filters.boardIds.length > 0) return filters.boardIds;
  return filters.boardId ? [filters.boardId] : [];
}

function isReturnedActionError(value: unknown): value is { actionError: string } | { permissionError: string } {
  return isActionMessageError(value) || isActionPermissionError(value);
}

function decodeCsvParam(value: string | null): string[] | undefined {
  if (!value) return undefined;
  const decoded = value
    .split(',')
    .map(item => decodeURIComponent(item).trim())
    .filter(item => item.length > 0);
  return decoded.length > 0 ? decoded : undefined;
}

function parseTicketListStateFromSearch(
  params: URLSearchParams,
  population: ReturnType<typeof readTicketPopulationParams>,
  allowSlaStatusFilter: boolean,
): {
  filters: Partial<ITicketListFilters>;
  page: number;
  pageSize: number;
  sortBy: string;
  sortDirection: 'asc' | 'desc';
  /** `where` clauses (or whole values) the URL carried that could not be applied. */
  droppedWhere: number;
} {
  const parsedPage = Number.parseInt(params.get('page') || '1', 10);
  const parsedPageSize = Number.parseInt(params.get('pageSize') || '10', 10);

  const sortByRaw = params.get('sortBy') || 'entered_at';
  const sortDirectionRaw = (params.get('sortDirection') || 'desc').toLowerCase();
  const sortBy = isTicketListSortKey(sortByRaw) ? sortByRaw : DEFAULT_TICKET_LIST_SORT_KEY;
  const sortDirection: 'asc' | 'desc' = sortDirectionRaw === 'asc' ? 'asc' : 'desc';

  const dueDateFilterRaw = params.get('dueDateFilter');
  const dueDateFilter = dueDateFilterRaw && ALLOWED_DUE_DATE_FILTERS.has(dueDateFilterRaw)
    ? (dueDateFilterRaw as ITicketListFilters['dueDateFilter'])
    : undefined;

  const responseStateRaw = params.get('responseState');
  const responseState = responseStateRaw && ALLOWED_RESPONSE_STATES.has(responseStateRaw)
    ? (responseStateRaw as ITicketListFilters['responseState'])
    : undefined;

  const slaStatusRaw = params.get('slaStatusFilter');
  const slaStatusFilter = allowSlaStatusFilter && slaStatusRaw && ALLOWED_SLA_STATUS_FILTERS.has(slaStatusRaw)
    ? (slaStatusRaw as ITicketListFilters['slaStatusFilter'])
    : undefined;

  const assignedTo = normalizeAssignedToIds(params.get('assignedToIds'));
  const decodedWhere = decodeTicketWhere(params.get('where'));

  const filters: Partial<ITicketListFilters> = foldLegacyClientId({
    ...population,
    boardId: params.get('boardId') || undefined,
    listView: params.get('listView') || undefined,
    boardIds: decodeCsvParam(params.get('boardIds')),
    excludeBoardIds: decodeCsvParam(params.get('excludeBoardIds')),
    clientId: params.get('clientId') || undefined,
    contactId: params.get('contactId') || undefined,
    statusId: params.get('statusId') || TICKET_STATUS_FILTER_OPEN,
    priorityId: params.get('priorityId') || 'all',
    categoryId: params.get('categoryId') || undefined,
    categoryIds: decodeCsvParam(params.get('categoryIds')),
    excludeCategoryIds: decodeCsvParam(params.get('excludeCategoryIds')),
    searchQuery: params.get('searchQuery') || '',
    boardFilterState: ALLOWED_BOARD_FILTER_STATES.has(params.get('boardFilterState') || '')
      ? (params.get('boardFilterState') as ITicketListFilters['boardFilterState'])
      : 'active',
    bundleView: ALLOWED_BUNDLE_VIEWS.has(params.get('bundleView') || '')
      ? (params.get('bundleView') as ITicketListFilters['bundleView'])
      : 'bundled',
    tags: decodeCsvParam(params.get('tags')),
    assignedToIds: assignedTo.assignedToIds,
    assignedTeamIds: decodeCsvParam(params.get('assignedTeamIds')),
    includeUnassigned: params.get('includeUnassigned') === 'true' || Boolean(assignedTo.includeUnassigned),
    dueDateFilter,
    dueDateFrom: params.get('dueDateFrom') || undefined,
    dueDateTo: params.get('dueDateTo') || undefined,
    responseState,
    slaStatusFilter,
    showOpenOnly: isTicketStatusOpenFilter(params.get('statusId') || TICKET_STATUS_FILTER_OPEN),
    sortBy,
    sortDirection,
  });

  return {
    filters,
    page: Number.isFinite(parsedPage) && parsedPage > 0 ? parsedPage : 1,
    pageSize: Number.isFinite(parsedPageSize) && parsedPageSize > 0 ? parsedPageSize : 10,
    sortBy,
    sortDirection,
    droppedWhere: decodedWhere.dropped,
  };
}

export interface TicketListMetadata {
  agentAvatarUrls: Record<string, string | null>;
  teamAvatarUrls: Record<string, string | null>;
  ticketTags: Record<string, ITag[]>;
}

function whereTagUniverses(options: {
  contactTagDefinitions?: { tag_id?: string }[];
  clientTagDefinitions?: { tag_id?: string }[];
}): Partial<Record<'contact.tags' | 'client.tags', ReadonlySet<string>>> {
  const universe: Partial<Record<'contact.tags' | 'client.tags', ReadonlySet<string>>> = {};
  if (Array.isArray(options.contactTagDefinitions)) {
    universe['contact.tags'] = new Set(options.contactTagDefinitions.map((d) => d.tag_id as string));
  }
  if (Array.isArray(options.clientTagDefinitions)) {
    universe['client.tags'] = new Set(options.clientTagDefinitions.map((d) => d.tag_id as string));
  }
  return universe;
}

interface TicketingDashboardContainerProps {
  consolidatedData: {
    options: TicketFormOptions;
    tickets: ITicketListItem[];
    totalCount: number;
    loadedAt?: number;
    metadata?: TicketListMetadata;
    /** Named views the caller's list offers, with their counts. Present only for a principal that has views. */
    views?: ITicketListViewSummary[];
    stats?: TicketStats;
    /** The reader is offered the responsibility column and filter (the seat shape is released and the reader is MSP staff). */
    seatResponsibilityOffered?: boolean;
    /** The handoff the reader may start on selected tickets (MSP staff: to client IT; a seat technician: to the MSP). Absent: none. */
    seatHandoffDirection?: 'client_it' | 'msp';
  };
  currentUser: Pick<IUser, 'user_id' | 'first_name' | 'last_name' | 'email' | 'tenant'>;
  showTicketStats?: boolean;
  canOpenReports?: boolean;
  initialFilters?: Partial<ITicketListFilters>;
  initialPage?: number;
  initialPageSize?: number;
  displaySettings?: TicketingDisplaySettings;
  initialTeams?: ITeam[];
  initialFormOptions?: TicketFormOptions | null;
  canUpdateTickets?: boolean;
  /** Ended or lapsed co-managed workspace: withdraw create/duplicate/template/delete controls. */
  workspaceReadOnly?: boolean;
  renderClientDetails?: React.ComponentProps<typeof TicketingDashboard>['renderClientDetails'];
  renderContactDetails?: React.ComponentProps<typeof TicketingDashboard>['renderContactDetails'];
  allowSlaStatusFilter?: boolean;
  useAlgaDeskQuickAddForm?: boolean;
  /** Decided by the page's server component: every smart search gate passed for this caller. */
  smartSearchAvailable?: boolean;
  /** App-owned slot rendered between the board tabs and the list. */
  listCallout?: React.ReactNode;
  /**
   * The list's named views, loaded by the page's server component, so the picker
   * does not load them again on mount.
   */
  initialListViewCollection?: ListViewCollection<TicketListViewFilters> | null;
  /**
   * The view the server already applied (null = it resolved none). The rows,
   * filters and page size below arrive through it, so the picker marks it active
   * without re-applying — which is what used to cost a second list fetch.
   * Undefined leaves resolution to the picker, as before.
   */
  initialAppliedListView?: ListViewSummary<TicketListViewFilters> | null;
  /** The viewer's stored page size, already read on the server (null = none stored). */
  initialPageSizePreference?: number | null;
  /** The viewer's remembered board tab, already read on the server (null = none stored). */
  initialLastActiveBoardPreference?: string | null;
  /** Server-loaded toolbar/header lookups; each one skips a mount-time server action. */
  initialFilterLocations?: WhereLocationOption[];
  /** The client the server loaded those locations for (null = tenant-wide). */
  initialFilterLocationsClientId?: string | null;
  /** Loaded for the same client as the locations. */
  initialFilterContactGroups?: WhereContactGroupOption[];
  initialBoardStats?: Record<string, BoardListStats> | null;
  initialBoardIdentities?: BoardIdentity[] | null;
  initialCanManageViewDefaults?: boolean;
  initialTemplatePermissions?: TicketTemplatePermissions | null;
  initialAllTags?: ITag[] | null;
  initialTagPermissions?: TagPermissions | null;
}

export default function TicketingDashboardContainer({
  consolidatedData,
  showTicketStats = false,
  canOpenReports = false,
  currentUser,
  initialFilters,
  initialPage = 1,
  initialPageSize = 10,
  displaySettings,
  initialTeams,
  initialFormOptions,
  canUpdateTickets,
  workspaceReadOnly,
  renderClientDetails,
  renderContactDetails,
  allowSlaStatusFilter = true,
  useAlgaDeskQuickAddForm = false,
  smartSearchAvailable = false,
  listCallout,
  initialListViewCollection,
  initialAppliedListView,
  initialPageSizePreference,
  initialLastActiveBoardPreference,
  initialFilterLocations,
  initialFilterLocationsClientId = null,
  initialFilterContactGroups,
  initialBoardStats,
  initialBoardIdentities,
  initialCanManageViewDefaults,
  initialTemplatePermissions,
  initialAllTags,
  initialTagPermissions,
}: TicketingDashboardContainerProps) {
  const { t } = useTranslation('features/tickets');
  const initialStatusId = initialFilters?.statusId ?? TICKET_STATUS_FILTER_OPEN;
  const latestFetchRequestIdRef = useRef(0);
  const filterFetchTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastAppliedSearchRef = useRef<string>('');
  // The initial-load `where` check runs once per mount; StrictMode re-runs effects.
  const initialWhereCheckedRef = useRef(false);
  // Likewise for naming the server-applied view in the address bar.
  const appliedViewUrlWrittenRef = useRef(false);
  // `t` may change identity per render; the mount effect must not re-run for it.
  const tRef = useRef(t);
  tRef.current = t;
  const navigatingAwayRef = useRef(false);

  const defaultSortBy = initialFilters?.sortBy ?? 'entered_at';
  const defaultSortDirection = initialFilters?.sortDirection ?? 'desc';

  // Use cached form options (two-phase: sessionStorage → server)
  // initialFormOptions or consolidatedData.options populates the cache on first load
  const { options: cachedFormOptions } = useTicketFormOptions(
    initialFormOptions ?? consolidatedData.options ?? null
  );
  // Effective options: cached hook result, or fall back to server-provided consolidated data
  const effectiveOptions = cachedFormOptions ?? consolidatedData.options;

  const emptyMetadata: TicketListMetadata = { agentAvatarUrls: {}, teamAvatarUrls: {}, ticketTags: {} };
  const [isLoading, setIsLoading] = useState(false);
  const [tickets, setTickets] = useState<ITicketListItem[]>(consolidatedData.tickets);
  const [loadedAt, setLoadedAt] = useState(() => consolidatedData.loadedAt ?? Date.now());
  const [loadedFilters, setLoadedFilters] = useState<Partial<ITicketListFilters>>(initialFilters ?? {});
  // The request behind the last full-list rows. A focused fetch replaces loadedFilters with the focused
  // request; when something other than a fetch ends the focus (a server refresh), this restores it.
  const fullListLoadedFiltersRef = useRef<Partial<ITicketListFilters>>(initialFilters ?? {});
  const [totalCount, setTotalCount] = useState<number>(consolidatedData.totalCount);
  const [stats, setStats] = useState(consolidatedData.stats);
  const [namedViews, setNamedViews] = useState<ITicketListViewSummary[] | undefined>(consolidatedData.views);
  const [seatResponsibilityOffered, setSeatResponsibilityOffered] = useState<boolean>(consolidatedData.seatResponsibilityOffered === true);
  const [seatHandoffDirection, setSeatHandoffDirection] = useState<'client_it' | 'msp' | undefined>(consolidatedData.seatHandoffDirection);
  const [ticketMetadata, setTicketMetadata] = useState<TicketListMetadata>(consolidatedData.metadata ?? emptyMetadata);
  const [currentPage, setCurrentPage] = useState(initialPage);
  const [pageSize, setPageSize] = useState(initialPageSize);
  const [sortBy, setSortBy] = useState<string>(defaultSortBy);
  const [sortDirection, setSortDirection] = useState<'asc' | 'desc'>(defaultSortDirection);

  // Live-change focus: a temporary "show exactly these tickets" overlay. It lives beside activeFilters and
  // is never written to the URL, saved views or the dirty-view baseline. `focusRef` is what the next
  // request is built from (a filter edit clears it at once); `focus` is what the rows on screen are.
  const [focus, setFocus] = useState<TicketListFocus | null>(null);
  const focusRef = useRef<TicketListFocus | null>(null);
  const shownFocusRef = useRef<TicketListFocus | null>(null);
  // The page the full list was on when focus began, restored when focus ends without an edit.
  const fullListPageRef = useRef<number | null>(null);
  const commitFocus = useCallback((next: TicketListFocus | null) => {
    focusRef.current = next;
    shownFocusRef.current = next;
    setFocus(next);
  }, []);

  const [activeFilters, setActiveFilters] = useState<Partial<ITicketListFilters>>(() => {
    return {
      statusId: initialStatusId,
      priorityId: 'all',
      searchQuery: '',
      boardFilterState: 'active',
      showOpenOnly: isTicketStatusOpenFilter(initialStatusId),
      bundleView: initialFilters?.bundleView ?? 'bundled',
      boardId: undefined,
      categoryId: undefined,
      assignedToIds: undefined,
      assignedTeamIds: undefined,
      includeUnassigned: false,
      dueDateFilter: undefined,
      sortBy: defaultSortBy,
      sortDirection: defaultSortDirection,
      ...initialFilters,
      ...(initialFilters?.quickStat && consolidatedData.stats ? {
        quickStat: { key: initialFilters.quickStat.key, asOf: consolidatedData.stats.asOf },
      } : {}),
    };
  });

  // Read the latest selection without making data loads depend on object identity.
  const activeFiltersRef = useRef(activeFilters);
  activeFiltersRef.current = activeFilters;

  const initialQuickStatKey = initialFilters?.quickStat?.key;
  // Sync state when consolidatedData changes (e.g., from router.refresh())
  useEffect(() => {
    if (activeFiltersRef.current.invalidReportLink) return;
    // The server's rows are the full list, so any focus overlay is over, and change tracking must
    // classify against the full list's request again rather than the focused ticket_id clause.
    if (shownFocusRef.current) setLoadedFilters(fullListLoadedFiltersRef.current);
    commitFocus(null);
    setTickets(consolidatedData.tickets);
    setTotalCount(consolidatedData.totalCount);
    setLoadedAt(consolidatedData.loadedAt ?? Date.now());
    setNamedViews(consolidatedData.views);
    setStats(consolidatedData.stats);
    if (initialQuickStatKey && consolidatedData.stats) {
      const quickStat = { key: initialQuickStatKey, asOf: consolidatedData.stats.asOf };
      setActiveFilters(filters => filters.quickStat?.key === initialQuickStatKey &&
        filters.quickStat.asOf !== quickStat.asOf ? { ...filters, quickStat } : filters);
    }
    setSeatResponsibilityOffered(consolidatedData.seatResponsibilityOffered === true);
    setSeatHandoffDirection(consolidatedData.seatHandoffDirection);
    if (consolidatedData.metadata) {
      setTicketMetadata(consolidatedData.metadata);
    }
    // A revalidatePath() inside a bulk action triggers an RSC refresh that can
    // abort the concurrent client-side fetchTickets request, leaving its promise
    // unsettled (so its finally never runs). The refresh itself delivers fresh
    // data here, so clear the loading spinner — otherwise it hangs forever.
    setIsLoading(false);
  }, [consolidatedData.tickets, consolidatedData.totalCount, consolidatedData.metadata, consolidatedData.views, consolidatedData.stats, consolidatedData.seatResponsibilityOffered, consolidatedData.seatHandoffDirection, initialQuickStatKey, commitFocus]);

  // Both preferences are read by the page's server component, which needs them
  // to decide the first fetch anyway. Handing the value in (with the user id, so
  // getCurrentUser is never needed either) is what keeps each of these hooks
  // from spending two server actions on mount re-learning it.
  const {
    value: storedPageSize,
    setValue: setStoredPageSize,
    hasLoadedInitial: hasLoadedPageSizePreference,
  } = useUserPreference<number>(
    TICKETS_PAGE_SIZE_SETTING,
    {
      defaultValue: initialPageSize,
      localStorageKey: TICKETS_PAGE_SIZE_SETTING,
      debounceMs: 300,
      userId: currentUser?.user_id,
      ...(initialPageSizePreference !== undefined
        ? { initialValue: initialPageSizePreference ?? initialPageSize }
        : {}),
    }
  );

  // Write-only here: the remembered tab is *restored* on the server, before the
  // first paint (server/src/app/msp/tickets/page.tsx), so this screen never has
  // to re-write the URL a beat after rendering. This hook only records where the
  // user went next.
  //
  // Not `skipServerFetch`, even though nothing here reads the value: that option
  // also silences savePreference, which is the one thing this hook is here for.
  // The server's value stands in for the mount read instead — and when the URL
  // names a board the server deliberately does not read the preference at all
  // (the URL wins outright, so the read would be wasted), which leaves this hook
  // one getUserPreference on those arrivals and none on the rest.
  const { setValue: setStoredActiveBoard } = useUserPreference<string>(
    TICKETS_LAST_ACTIVE_BOARD_SETTING,
    {
      // '' means the "All tickets" tab — a distinct, storable choice rather than
      // "unset", so returning to All is remembered like any other tab.
      defaultValue: '',
      localStorageKey: TICKETS_LAST_ACTIVE_BOARD_SETTING,
      // Written on discrete clicks, so there is nothing to coalesce. The hook's
      // unmount cleanup cancels a pending debounce timer, so a 500ms delay would
      // drop the write when the user clears the board and leaves immediately.
      debounceMs: 0,
      userId: currentUser?.user_id,
      ...(initialLastActiveBoardPreference !== undefined
        ? { initialValue: initialLastActiveBoardPreference ?? '' }
        : {}),
    }
  );

  /**
   * The user has asked to leave the list. Everything that would still write to
   * history from here on is stale by definition, so the flag is set before the
   * router.push rather than after it — the whole window that has to be closed
   * is the one where the push is in flight and window.location has not moved.
   */
  const markNavigatingAway = useCallback(() => {
    navigatingAwayRef.current = true;
    if (filterFetchTimeoutRef.current) {
      clearTimeout(filterFetchTimeoutRef.current);
      filterFetchTimeoutRef.current = null;
    }
  }, []);

  // …and lifts again on the way back. Export, Import and every bulk action are
  // *intercepted* routes: the list stays mounted underneath them, so a flag that
  // only ever went one way would leave the address bar ignoring filter changes
  // for the rest of the session once the user had opened one dialog.
  const pathname = usePathname();
  useEffect(() => {
    if (pathname === TICKET_LIST_PATHNAME) {
      navigatingAwayRef.current = false;
    }
  }, [pathname]);

  // Function to sync filter state and pagination to URL
  const updateURLWithFilters = useCallback((
    filters: Partial<ITicketListFilters>,
    page?: number,
    pageSize?: number,
    historyMode: 'replace' | 'push' = 'replace',
    namedViewId?: string | null,
  ) => {
    // The list is no longer the page being described: writing here would replace
    // the history entry the router just pushed for the ticket detail and bounce
    // the user straight back to the list. lastAppliedSearchRef is deliberately
    // left untouched — nothing was applied, so a later popstate must still be
    // able to tell that the URL differs from what this screen last rendered.
    if (!shouldWriteTicketListUrl({
      pathname: typeof window === 'undefined' ? null : window.location.pathname,
      hasNavigatedAway: navigatingAwayRef.current,
    })) {
      return;
    }

    if (filters.invalidReportLink) return;

    const params = new URLSearchParams();
    writeTicketPopulationParams(params, filters);

    // Add pagination params
    if (page && page !== 1) params.set('page', String(page));
    if (pageSize && pageSize !== 10) params.set('pageSize', String(pageSize));

    // Only add non-default/non-empty values to URL
    if (filters.boardIds && Array.isArray(filters.boardIds) && filters.boardIds.length > 0) {
      params.set('boardIds', filters.boardIds.join(','));
    } else if (filters.boardId) {
      params.set('boardId', filters.boardId);
    }
    if (filters.excludeBoardIds && Array.isArray(filters.excludeBoardIds) && filters.excludeBoardIds.length > 0) {
      params.set('excludeBoardIds', filters.excludeBoardIds.join(','));
    }
    // The client filter travels in `where` (client.id); a legacy `clientId` is folded on the way in.
    if (filters.contactId) params.set('contactId', filters.contactId);
    if (filters.statusId && filters.statusId !== TICKET_STATUS_FILTER_OPEN) params.set('statusId', filters.statusId);
    if (filters.priorityId && filters.priorityId !== 'all') params.set('priorityId', filters.priorityId);
    if (filters.categoryIds && Array.isArray(filters.categoryIds) && filters.categoryIds.length > 0) {
      params.set('categoryIds', filters.categoryIds.join(','));
    } else if (filters.categoryId) {
      params.set('categoryId', filters.categoryId);
    }
    if (filters.excludeCategoryIds && Array.isArray(filters.excludeCategoryIds) && filters.excludeCategoryIds.length > 0) {
      params.set('excludeCategoryIds', filters.excludeCategoryIds.join(','));
    }
    if (filters.searchQuery) params.set('searchQuery', filters.searchQuery);
    if (filters.boardFilterState && filters.boardFilterState !== 'active') {
      params.set('boardFilterState', filters.boardFilterState);
    }
    if (filters.tags && Array.isArray(filters.tags) && filters.tags.length > 0) {
      // Encode each tag to handle special characters like commas
      const encodedTags = filters.tags.map(tag => encodeURIComponent(String(tag)));
      params.set('tags', encodedTags.join(','));
    }
    const whereParam = encodeTicketWhere(filters.where);
    if (whereParam) params.set('where', whereParam);
    if (filters.listView) params.set('listView', filters.listView);
    if (filters.sortBy && filters.sortBy !== 'entered_at') {
      params.set('sortBy', filters.sortBy);
    }
    if (filters.sortDirection && filters.sortDirection !== 'desc') {
      params.set('sortDirection', filters.sortDirection);
    }
    if (filters.assignedToIds && Array.isArray(filters.assignedToIds) && filters.assignedToIds.length > 0) {
      params.set('assignedToIds', filters.assignedToIds.join(','));
    }
    if (filters.assignedTeamIds && Array.isArray(filters.assignedTeamIds) && filters.assignedTeamIds.length > 0) {
      params.set('assignedTeamIds', filters.assignedTeamIds.join(','));
    }
    if (filters.includeUnassigned) {
      params.set('includeUnassigned', 'true');
    }
    if (filters.dueDateFilter && filters.dueDateFilter !== 'all') {
      params.set('dueDateFilter', filters.dueDateFilter);
    }
    if (filters.dueDateFrom) {
      params.set('dueDateFrom', filters.dueDateFrom);
    }
    if (filters.dueDateTo) {
      params.set('dueDateTo', filters.dueDateTo);
    }
    if (filters.responseState && filters.responseState !== 'all') {
      params.set('responseState', filters.responseState);
    }
    if (allowSlaStatusFilter && filters.slaStatusFilter && filters.slaStatusFilter !== 'all') {
      params.set('slaStatusFilter', filters.slaStatusFilter);
    }
    if (filters.bundleView && filters.bundleView !== 'bundled') {
      params.set('bundleView', filters.bundleView);
    }
    // The applied named view is carried through every filter rewrite so the
    // address bar keeps naming the view being refined. An apply passes the view
    // it just put on screen (or null for "Default view") so the filters and the
    // view are a single write; a plain edit passes nothing and reads the live
    // view back out of the address bar.
    const activeNamedView = namedViewId === undefined
      ? new URLSearchParams(window.location.search).get(LIST_VIEW_URL_PARAM)
      : namedViewId;
    if (activeNamedView && !filters.reportScope && !filters.quickStat) {
      params.set(LIST_VIEW_URL_PARAM, activeNamedView);
    }

    // Update URL without triggering a server-side re-render. Board-tab moves
    // push so back/forward walks the tabs; every other filter edit replaces, so
    // refining a view does not bury the previous page in history.
    const newURL = params.toString() ? `/msp/tickets?${params.toString()}` : '/msp/tickets';
    if (historyMode === 'push') {
      window.history.pushState(null, '', newURL);
    } else {
      window.history.replaceState(null, '', newURL);
    }
    lastAppliedSearchRef.current = params.toString() ? `?${params.toString()}` : '';
  }, []);

  const fetchTickets = useCallback(async (
    filters: Partial<ITicketListFilters>,
    page: number,
    pageSize: number,
    /** `focus`: the overlay to request; omitted means the current one, null the full list. */
    overrides?: { sortBy?: string; sortDirection?: 'asc' | 'desc'; preserveOnError?: boolean; refreshStat?: boolean; focus?: TicketListFocus | null }
  ): Promise<boolean> => {
    if (filters.invalidReportLink || activeFiltersRef.current.invalidReportLink) return false;
    console.log('[Container] fetchTickets called with:', { filters, page, pageSize });
    if (!currentUser) {
      toast.error(t('errors.performActionAuthRequired', 'You must be logged in to perform this action'));
      return false;
    }
    const requestId = ++latestFetchRequestIdRef.current;
    const requestFocus = overrides && 'focus' in overrides ? overrides.focus ?? null : focusRef.current;
    setIsLoading(true);
    try {
      const effectiveSortBy = overrides?.sortBy ?? filters.sortBy ?? sortBy ?? 'entered_at';
      const effectiveSortDirection: 'asc' | 'desc' =
        overrides?.sortDirection ?? filters.sortDirection ?? sortDirection ?? 'desc';

      // LEVERAGE: friction list-request-builder — the list request is assembled inline here and again for export/select-all in the dashboard; focus had to bypass the inline defaults block and be mirrored in both places.
      const currentFiltersWithDefaults: ITicketListFilters = requestFocus
        ? buildFocusedListFilters(requestFocus, {
            sortBy: effectiveSortBy,
            sortDirection: effectiveSortDirection,
            reportScope: filters.reportScope,
            reportWhere: filters.reportWhere,
          })
        : {
        reportScope: filters.reportScope,
        reportWhere: filters.reportWhere,
        quickStat: overrides?.refreshStat && filters.quickStat ? { key: filters.quickStat.key } : filters.quickStat,
        boardId: filters.boardId || undefined,
        boardIds: filters.boardIds && filters.boardIds.length > 0 ? filters.boardIds : undefined,
        excludeBoardIds: filters.excludeBoardIds && filters.excludeBoardIds.length > 0 ? filters.excludeBoardIds : undefined,
        statusId: filters.statusId || TICKET_STATUS_FILTER_OPEN,
        priorityId: filters.priorityId || 'all',
        categoryId: filters.categoryId || undefined,
        categoryIds: filters.categoryIds && filters.categoryIds.length > 0 ? filters.categoryIds : undefined,
        excludeCategoryIds: filters.excludeCategoryIds && filters.excludeCategoryIds.length > 0 ? filters.excludeCategoryIds : undefined,
        clientId: filters.clientId || undefined,
        contactId: filters.contactId || undefined,
        searchQuery: filters.searchQuery || '',
        boardFilterState: filters.boardFilterState || 'active',
        showOpenOnly: shouldApplyOpenOnlyStatusFilter(filters.statusId, filters.showOpenOnly),
        tags: filters.tags && filters.tags.length > 0 ? Array.from(new Set(filters.tags)) : undefined,
        assignedToIds: filters.assignedToIds && filters.assignedToIds.length > 0 ? filters.assignedToIds : undefined,
        assignedTeamIds: filters.assignedTeamIds && filters.assignedTeamIds.length > 0 ? filters.assignedTeamIds : undefined,
        includeUnassigned: filters.includeUnassigned || undefined,
        dueDateFilter: filters.dueDateFilter || undefined,
        dueDateFrom: filters.dueDateFrom || undefined,
        dueDateTo: filters.dueDateTo || undefined,
        responseState: filters.responseState || undefined,
        slaStatusFilter: allowSlaStatusFilter ? (filters.slaStatusFilter || undefined) : undefined,
        sortBy: effectiveSortBy,
        sortDirection: effectiveSortDirection,
        bundleView: filters.bundleView || 'bundled',
        listView: filters.listView || undefined,
        where: filters.where && filters.where.clauses.length > 0 ? filters.where : undefined,
      };

      console.log('[Container] Fetching with defaults:', currentFiltersWithDefaults);
      const result = await fetchTicketsWithPagination(
        currentFiltersWithDefaults,
        page,
        pageSize,
        ...(showTicketStats && !requestFocus ? [true] as const : []),
      );

      if (requestId !== latestFetchRequestIdRef.current) {
        return false;
      }

      if (isReturnedActionError(result)) {
        // Pass the payload through unflattened: handleError prefers a returned
        // user-safe actionError over the fallback, but only for that channel.
        handleError(result, t('errors.fetchTickets', 'Failed to fetch tickets'));
        if (!overrides?.preserveOnError) {
          setTickets([]);
          setTotalCount(0);
          // Counts describe the full list, so a failed focused page leaves them.
          if (!requestFocus) setStats(undefined);
          commitFocus(requestFocus);
        } else focusRef.current = shownFocusRef.current;
        return false;
      }

      console.log('[Container] Fetch completed, got tickets:', result.tickets.length);
      // One batch: the rows, the request they answer and the overlay they belong to change together.
      commitFocus(requestFocus);
      setTickets(result.tickets);
      setLoadedAt(typeof result.loadedAt === 'number' ? result.loadedAt : Date.now());
      let resolvedFilters = currentFiltersWithDefaults;
      if (currentFiltersWithDefaults.quickStat && result.stats) {
        const quickStat = { key: currentFiltersWithDefaults.quickStat.key, asOf: result.stats.asOf };
        resolvedFilters = { ...currentFiltersWithDefaults, quickStat };
        if (activeFiltersRef.current === filters && quickStat.asOf !== filters.quickStat?.asOf) {
          const next = { ...filters, quickStat };
          activeFiltersRef.current = next;
          setActiveFilters(next);
        }
      }
      setLoadedFilters(resolvedFilters);
      if (!requestFocus) fullListLoadedFiltersRef.current = resolvedFilters;
      setTotalCount(result.totalCount);
      // Counts describe the full list, never the focused rows.
      if (!requestFocus) {
        setNamedViews(result.views);
        setStats(result.stats);
      }
      setSeatResponsibilityOffered(result.seatResponsibilityOffered === true);
      setSeatHandoffDirection(result.seatHandoffDirection);
      if (result.metadata) {
        setTicketMetadata(result.metadata);
      }
      return true;
      // Note: callers are responsible for setting activeFilters, sortBy, sortDirection
      // before calling fetchTickets. Setting them here would create new object references
      // that cascade through dependencies and cause re-render loops.

    } catch (error) {
      if (requestId !== latestFetchRequestIdRef.current) {
        return false;
      }
      handleError(error, t('errors.fetchTickets', 'Failed to fetch tickets'));
      if (!overrides?.preserveOnError) {
        setTickets([]);
        setTotalCount(0);
        if (!requestFocus) setStats(undefined);
        commitFocus(requestFocus);
      } else focusRef.current = shownFocusRef.current;
      return false;
    } finally {
      // Clear loading only if this is still the latest request. A superseded
      // (older) fetch must not flip the spinner off while a newer one is in
      // flight, and an orphaned fetch must not be able to keep it stuck.
      if (requestId === latestFetchRequestIdRef.current) {
        setIsLoading(false);
      }
    }
  }, [allowSlaStatusFilter, commitFocus, currentUser, showTicketStats, sortBy, sortDirection, t]);

  // Keep the stored page-size effect independent of fetch callback changes.
  const fetchTicketsRef = useRef(fetchTickets);
  fetchTicketsRef.current = fetchTickets;
  // Reloads the full list with its own filters (never the focused request on screen), returning to the
  // page it was on. Banner "Refresh list" and the notice's "Show all tickets" both land here.
  const refreshListForChanges = useCallback(async () => {
    const page = focusRef.current ? fullListPageRef.current ?? 1 : currentPage;
    const ok = await fetchTickets(activeFiltersRef.current, page, pageSize, { preserveOnError: true, refreshStat: true, focus: null });
    if (ok) {
      fullListPageRef.current = null;
      setCurrentPage(page);
    }
    return ok;
  }, [currentPage, fetchTickets, pageSize]);
  // Replaces the list with just the tickets of one changed kind. Filters stay as they are on screen's
  // controls; the overlay is not combined with them, apart from the report scope it must stay inside.
  const focusOnChanges = useCallback(async (kind: ChangedKind, ticketIds: string[], capped?: boolean) => {
    const next = createTicketListFocus(kind, ticketIds, capped ? ticketIds.length + 1 : ticketIds.length);
    const enteringFrom = focusRef.current ? null : currentPage;
    const ok = await fetchTickets(activeFiltersRef.current, 1, pageSize, { preserveOnError: true, focus: next });
    if (ok) {
      if (enteringFrom !== null) fullListPageRef.current = enteringFrom;
      setCurrentPage(1);
    }
    return ok;
  }, [currentPage, fetchTickets, pageSize]);

  // ── Board-level view configuration ──────────────────────────────────────────
  //
  // A pinned board tab is a workspace, not a filter preset: arriving at one
  // applies the board's stored default view. Resolution goes through the single
  // shared resolver (board document → tenant document → catalog) so this screen,
  // the board settings preview and the tenant display-settings screen can never
  // compute a view three different ways.
  //
  // The board document is already in hand — boardOptions are full board rows —
  // so applying a default view costs no extra round trip and, critically, layers
  // into the *existing* merge path below rather than becoming a second effect
  // that fires its own fetch. One fetch per navigation is a property the smoke
  // pass on this branch established and this must not spend.
  const tenantViewSettings = useMemo(
    () => sanitizeStoredTicketView(displaySettings?.list) ?? undefined,
    [displaySettings?.list]
  );

  const storedBoardViews = useMemo(() => {
    const map = new Map<string, TicketViewSettings | null>();
    for (const board of effectiveOptions.boardOptions) {
      if (board.board_id) {
        // Sanitized, not cast: the row is a JSONB document that may predate or
        // postdate this code, and one stale key must not be able to poison the
        // resolved view (or spread junk into ITicketListFilters).
        map.set(board.board_id, sanitizeStoredTicketView(board.list_view_settings));
      }
    }
    return map;
  }, [effectiveOptions.boardOptions]);

  // What a save/reset just wrote, layered over what the (session-cached) board
  // options say. Real state rather than a mutation of the memo above: the dirty
  // dot is derived from the saved document, so if saving only mutated a cached
  // Map the comparison would keep reading the pre-save value and the dot would
  // never clear. Keyed by board id, with a sentinel for the tenant layer.
  const [justSavedViews, setJustSavedViews] = useState<Record<string, TicketViewSettings | null>>({});

  const boardViewFor = useCallback((boardId: string | null): TicketViewSettings | null => {
    const key = boardId ?? TENANT_VIEW_KEY;
    if (key in justSavedViews) {
      return justSavedViews[key];
    }
    return boardId ? storedBoardViews.get(boardId) ?? null : tenantViewSettings ?? null;
  }, [justSavedViews, storedBoardViews, tenantViewSettings]);

  // Universes for validate-on-read. A captured id that no longer resolves is
  // dropped rather than applied — a dead statusId applied verbatim produces an
  // empty list on a board that has tickets, which reads as a bug rather than as
  // stale configuration. Same precedent as resolveInitialBoardTab dropping a
  // stored board that no longer exists.
  const knownFilterIds = useMemo(() => ({
    statusIds: effectiveOptions.statusOptions.map(option => option.value),
    priorityIds: effectiveOptions.priorityOptions.map(option => option.value),
    categoryIds: [
      ...effectiveOptions.categories.map((category: { category_id: string }) => category.category_id),
      ...((effectiveOptions as { retainedCategoryIds?: string[] }).retainedCategoryIds ?? []),
    ],
    // R9: another ITIL board's copy of a standard category is translated, not dropped. An older
    // cached options payload has no aliases, which means "nothing to translate".
    categoryAliases: (effectiveOptions as { categoryAliases?: Record<string, string> }).categoryAliases,
    // No clientIds universe: the client filter is a server-searched picker, so a saved client id
    // cannot be validated without loading every client. An absent universe means "cannot validate".
    userIds: effectiveOptions.users.map((user: { user_id: string }) => user.user_id),
    // Contact / client tag universes for `where`. An older cached options payload has no such list:
    // leave the universe absent ("cannot validate") rather than empty ("everything is deleted").
    whereTagIds: whereTagUniverses(effectiveOptions),
  }), [
    effectiveOptions.statusOptions,
    effectiveOptions.priorityOptions,
    effectiveOptions.categories,
    (effectiveOptions as { retainedCategoryIds?: string[] }).retainedCategoryIds,
    (effectiveOptions as { categoryAliases?: Record<string, string> }).categoryAliases,
    effectiveOptions.users,
    effectiveOptions.contactTagDefinitions,
    effectiveOptions.clientTagDefinitions,
  ]);

  /** The fully-layered view for a board (null = the All-tickets tab). */
  const resolveViewForBoard = useCallback((boardId: string | null): ResolvedTicketViewSettings => (
    resolveTicketViewSettings({
      board: boardId ? boardViewFor(boardId) : null,
      tenant: boardViewFor(null),
    })
  ), [boardViewFor]);

  // The non-filter half of the view (columns, order, density). It is not URL
  // state and not a query input, so it lives here rather than in activeFilters,
  // and it applies on arrival even when the URL carries filter params — a link
  // expresses which tickets to show, never which columns to show them in.
  const [viewPresentation, setViewPresentation] = useState<ResolvedTicketViewSettings>(() => {
    const baseline = resolveViewForBoard(
      initialFilters?.boardIds?.length === 1 ? initialFilters.boardIds[0] : initialFilters?.boardId ?? null
    );
    // The server applied a named view: its columns and density are part of that
    // view, and layering them in here (pure, no fetch) is what makes the first
    // paint the view the rows already came from.
    return initialAppliedListView
      ? ticketListViewPresentation(initialAppliedListView.settings, baseline)
      : baseline;
  });

  const applyBoardViewPresentation = useCallback((boardId: string | null) => {
    setViewPresentation(resolveViewForBoard(boardId));
  }, [resolveViewForBoard]);
  // Held in a ref for syncFromUrl: putting it in that callback's deps would
  // re-create it on every board-options change and churn the popstate listener
  // the history handling depends on staying attached.
  const applyBoardViewPresentationRef = useRef(applyBoardViewPresentation);
  applyBoardViewPresentationRef.current = applyBoardViewPresentation;

  /**
   * The list's neutral starting state — what a tab looks like before any stored
   * view is layered on. Shared by arrival and by the changed-dot comparison, so
   * "nothing has been changed" means the same thing to both. If they defined it
   * separately, a pristine board would read as permanently dirty.
   */
  const neutralListFilters = useCallback((): Partial<ITicketListFilters> => ({
    statusId: TICKET_STATUS_FILTER_OPEN,
    priorityId: 'all',
    showOpenOnly: true,
    boardFilterState: 'active',
    bundleView: activeFiltersRef.current.bundleView ?? 'bundled',
    searchQuery: '',
    sortBy: 'entered_at',
    sortDirection: 'desc',
  }), []);

  /**
   * Did the URL the page was *entered* with carry filter params?
   *
   * Captured once, at mount, and never re-read — because updateURLWithFilters
   * writes the live filter state back into the address bar, so from the first
   * arrival onwards window.location.search reflects the app's own output rather
   * than anything the user linked to. Re-reading it per click is what made board
   * default filters stop applying after the first filtered navigation.
   */
  const entryUrlHasFilterOpinion = useRef(
    typeof window !== 'undefined' && hasTicketViewFilterParams(window.location.search)
  );

  /**
   * The filters a board tab arrival produces, or null when the board's stored
   * filters must not apply.
   *
   * Precedence: URL filter params → board → tenant → catalog. A shared link that
   * names filters always wins, which is the only rule under which sending
   * someone a link means anything.
   */
  const boardArrivalFilters = useCallback((
    boardId: string | null,
    boardSelection: Partial<ITicketListFilters>,
    trigger: BoardArrivalTrigger,
  ): Partial<ITicketListFilters> | null => {
    if (!shouldApplyBoardDefaultView({
      trigger,
      urlHasFilterOpinion: entryUrlHasFilterOpinion.current,
    })) {
      return null;
    }
    // No early-return for "this board stores no filters". A board that has been
    // configured with nothing still has a view — the neutral one — and arriving
    // at it must produce that, not whatever the previous board left behind.
    // Returning null here made an unconfigured board inherit the filters of
    // whichever board you came from, which is the same defect as reading the
    // URL per click, one layer down.
    const resolved = resolveViewForBoard(boardId);
    return buildBoardArrivalFilters({
      baseline: neutralListFilters(),
      boardSelection,
      viewFilters: validateCapturedFilters(
        resolved.filters,
        knownFilterIds,
        // Pseudo-filters, not ids: they must survive validation untouched.
        [TICKET_STATUS_FILTER_OPEN, 'all'],
      ),
    });
  }, [resolveViewForBoard, knownFilterIds, neutralListFilters]);

  const syncFromUrl = useCallback(async (search: string) => {
    const normalizedSearch = search || '';
    if (normalizedSearch === lastAppliedSearchRef.current) return;

    // A history move supersedes any filter edit still sitting in the debounce
    // window; letting it fire would refetch (and re-render) the state the user
    // just navigated away from.
    if (filterFetchTimeoutRef.current) {
      clearTimeout(filterFetchTimeoutRef.current);
      filterFetchTimeoutRef.current = null;
    }
    const params = new URLSearchParams(normalizedSearch);
    const population = readTicketPopulationParams(params, allowSlaStatusFilter);
    lastAppliedSearchRef.current = normalizedSearch;
    if (population.invalidReportLink) {
      ++latestFetchRequestIdRef.current;
      activeFiltersRef.current = population;
      setActiveFilters(population);
      setLoadedFilters({});
      commitFocus(null);
      fullListPageRef.current = null;
      setTickets([]);
      setTotalCount(0);
      setStats(undefined);
      setIsLoading(false);
      return;
    }

    const parsed = parseTicketListStateFromSearch(params, population, allowSlaStatusFilter);
    setCurrentPage(parsed.page);
    setPageSize(parsed.pageSize);
    setSortBy(parsed.sortBy);
    setSortDirection(parsed.sortDirection);
    activeFiltersRef.current = parsed.filters;
    setActiveFilters(parsed.filters);
    if (parsed.droppedWhere > 0) {
      toast(t('filters.droppedFromLink', 'Some filters in this link are not valid and were ignored.'));
    }
    // Columns and density are not URL state, so a history step has to be told
    // which board it landed on for them to follow. Presentation only: the
    // filters come from the URL, which already *is* the state a back step is
    // restoring, so no board default is re-applied and no second fetch occurs.
    const restoredBoardId = parsed.filters.boardIds?.length === 1
      ? parsed.filters.boardIds[0]
      : parsed.filters.boardId ?? null;
    applyBoardViewPresentationRef.current(restoredBoardId);
    focusRef.current = null;
    fullListPageRef.current = null;
    await fetchTickets(parsed.filters, parsed.page, parsed.pageSize, {
      sortBy: parsed.sortBy,
      sortDirection: parsed.sortDirection,
      focus: null,
    });
  }, [allowSlaStatusFilter, commitFocus, fetchTickets]);

  useEffect(() => {
    if (typeof window === 'undefined') {
      return;
    }

    lastAppliedSearchRef.current = window.location.search;

    // AC12 on a fresh load: the seed above is why syncFromUrl never runs on
    // mount, so an invalid `where` would otherwise be dropped silently (SSR
    // already filtered it out) and linger in the URL. Toast once, then rewrite
    // the URL to only the valid clauses. No refetch: the server rendered the
    // list from the same valid clauses.
    // LEVERAGE: pattern dropped-where-toast — same toast/dropped shape as syncFromUrl
    if (!initialWhereCheckedRef.current) {
      initialWhereCheckedRef.current = true;
      const initialParams = new URLSearchParams(window.location.search);
      const decoded = decodeTicketWhere(initialParams.get('where'));
      if (decoded.dropped > 0) {
        toast(tRef.current('filters.droppedFromLink', 'Some filters in this link are not valid and were ignored.'));
        const validWhere = encodeTicketWhere(decoded.where);
        if (validWhere) {
          initialParams.set('where', validWhere);
        } else {
          initialParams.delete('where');
        }
        const rewrittenSearch = initialParams.toString() ? `?${initialParams.toString()}` : '';
        window.history.replaceState(null, '', `${window.location.pathname}${rewrittenSearch}${window.location.hash}`);
        lastAppliedSearchRef.current = rewrittenSearch;
      }
    }

    // The opening named view was resolved and applied on the server, so the
    // apply that used to write the address bar never runs. The URL still has to
    // say what is on screen: a back step inside the list rebuilds its state
    // straight out of it (syncFromUrl above), and a copied link has to open the
    // same list for the next person. One replaceState — the same single write
    // the apply made, filters and `view=` together — so no fetch and no extra
    // history entry.
    if (initialAppliedListView && !appliedViewUrlWrittenRef.current) {
      appliedViewUrlWrittenRef.current = true;
      updateURLWithFilters(
        activeFiltersRef.current,
        initialPage,
        initialPageSize,
        'replace',
        initialAppliedListView.view_id,
      );
    }

    const handlePopState = () => {
      void syncFromUrl(window.location.search);
    };
    const handlePageShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        lastAppliedSearchRef.current = '__pageshow__';
        void syncFromUrl(window.location.search);
      }
    };

    window.addEventListener('popstate', handlePopState);
    window.addEventListener('pageshow', handlePageShow);
    return () => {
      window.removeEventListener('popstate', handlePopState);
      window.removeEventListener('pageshow', handlePageShow);
      // Clean up any pending debounced filter fetch
      if (filterFetchTimeoutRef.current) {
        clearTimeout(filterFetchTimeoutRef.current);
      }
    };
  }, [syncFromUrl]);

  // The page size a server-applied named view states, which outranks the
  // remembered preference exactly as `?pageSize=` does — an apply in the picker
  // sets it the same way. Only while the list is still showing it: once the user
  // changes the page size, the preference is back in charge.
  const appliedViewPageSizeRef = useRef(
    initialAppliedListView?.settings.pageSize ?? null
  );

  useEffect(() => {
    if (!hasLoadedPageSizePreference) {
      return;
    }

    if (typeof window !== 'undefined') {
      const hasExplicitPageSizeInUrl = new URLSearchParams(window.location.search).has('pageSize');
      if (hasExplicitPageSizeInUrl) {
        return;
      }
    }

    if (appliedViewPageSizeRef.current === pageSize) {
      return;
    }

    const normalizedPageSize = storedPageSize ?? initialPageSize;
    if (normalizedPageSize === pageSize) {
      return;
    }

    setCurrentPage(1);
    setPageSize(normalizedPageSize);
    updateURLWithFilters(activeFiltersRef.current, 1, normalizedPageSize);
    void fetchTicketsRef.current(activeFiltersRef.current, 1, normalizedPageSize);
  }, [
    hasLoadedPageSizePreference,
    storedPageSize,
    pageSize,
    initialPageSize,
    updateURLWithFilters,
  ]);

  // The last-active board tab used to be restored here, by an effect that fired
  // once the preference resolved — a second fetch, a visible board jump a beat
  // after first paint, and a history write that could land after the user had
  // already clicked into a ticket and bounce them back to the list. It is now
  // resolved on the server (server/src/app/msp/tickets/page.tsx), so the board
  // arrives in initialFilters and nothing here re-writes the URL on arrival.

  const handlePageChange = useCallback(async (newPage: number) => {
    setCurrentPage(newPage);
    // A focused page is not a page of the list the URL describes.
    if (!focusRef.current) updateURLWithFilters(activeFilters, newPage, pageSize);
    await fetchTickets(activeFilters, newPage, pageSize);
  }, [fetchTickets, activeFilters, pageSize, updateURLWithFilters]);

  const handlePageSizeChange = useCallback(async (newPageSize: number) => {
    setPageSize(newPageSize);
    setStoredPageSize(newPageSize);
    setCurrentPage(1); // Reset to page 1 when page size changes
    updateURLWithFilters(activeFilters, 1, newPageSize);
    await fetchTickets(activeFilters, 1, newPageSize);
  }, [fetchTickets, activeFilters, updateURLWithFilters, setStoredPageSize]);

  // Id of the named saved view on screen, or null for Default view.
  const activeNamedViewIdRef = useRef<string | null>(initialAppliedListView?.view_id ?? null);

  const handleFilterChange = useCallback((
    update: Partial<ITicketListFilters>,
    options?: TicketFilterChangeOptions,
  ) => {
    // Non-empty update: skip if no values actually differ (guards against
    // controlled components that call onChange on mount to normalize state).
    // Empty update ({}) = force refresh (e.g., after bundling tickets).
    const updateKeys = Object.keys(update);
    const isForceRefresh = updateKeys.length === 0;
    if (!isForceRefresh) {
      const current = activeFiltersRef.current;
      const hasRealChange = updateKeys.some((key) => {
        const newVal = update[key as keyof ITicketListFilters];
        const oldVal = current[key as keyof ITicketListFilters];
        if (newVal === oldVal) return false;
        if (Array.isArray(newVal) && Array.isArray(oldVal)) {
          return newVal.length !== oldVal.length || newVal.some((v, i) => v !== (oldVal as unknown[])[i]);
        }
        return true;
      });
      if (!hasRealChange) return;
    }

    // Editing the list while focused first leaves focus: the edit applies to the full list's filters,
    // and no other request may be built from the overlay in the meantime.
    focusRef.current = null;
    fullListPageRef.current = null;
    setCurrentPage(1);
    let mergedFilters: Partial<ITicketListFilters> = {
      ...activeFiltersRef.current,
      ...update,
      sortBy,
      sortDirection,
    };
    if (mergedFilters.quickStat && !('quickStat' in update)) {
      mergedFilters.quickStat = { key: mergedFilters.quickStat.key };
    }
    // Auto-derive showOpenOnly when statusId changes
    if ('statusId' in update) {
      mergedFilters.showOpenOnly = isTicketStatusOpenFilter(update.statusId);
    }

    // A board-tab move is an *arrival*, so the destination board's stored view
    // replaces the outgoing board's rather than refining it — otherwise a
    // board's appearance would depend on where you came from, which is the
    // property the tab strip exists to remove. This layers into the same merge
    // that was about to happen, so the single debounced fetch below still fires
    // exactly once; it does not become a second effect with its own fetch.
    if (options && 'activeBoardTab' in options) {
      const destinationBoardId = options.activeBoardTab ?? null;
      applyBoardViewPresentation(destinationBoardId);
      const arrival = boardArrivalFilters(destinationBoardId, update, 'tab-click');
      if (arrival) {
        const { reportScope, reportWhere } = mergedFilters;
        mergedFilters = {
          ...arrival,
          ...(reportScope ? { reportScope, reportWhere } : {}),
          sortBy: arrival.sortBy ?? sortBy,
          sortDirection: arrival.sortDirection ?? sortDirection,
        };
        if (mergedFilters.sortBy !== sortBy) setSortBy(mergedFilters.sortBy as string);
        if (mergedFilters.sortDirection !== sortDirection) {
          setSortDirection(mergedFilters.sortDirection as 'asc' | 'desc');
        }
      }
    }

    // Captured before the ref is overwritten below.
    const previousBoardScope = boardScopeOf(activeFiltersRef.current);

    setActiveFilters(mergedFilters);
    // Update ref immediately so rapid back-to-back calls merge with fresh state
    activeFiltersRef.current = mergedFilters;
    updateURLWithFilters(mergedFilters, 1, pageSize, options?.pushHistory ? 'push' : 'replace');

    // Board tabs are the only navigation-shaped filter change, so they are the
    // only ones that update "where the user was last". Keyed on presence, not
    // truthiness: null is the "All tickets" tab, not an absent value.
    if (options && 'activeBoardTab' in options) {
      setStoredActiveBoard(options.activeBoardTab ?? '');
    } else if (
      ('boardIds' in update || 'boardId' in update) &&
      boardScopeWasCleared(previousBoardScope, boardScopeOf(mergedFilters)) &&
      !activeNamedViewIdRef.current
    ) {
      // Removing the board chip, Reset, or widening to several boards on the
      // Default view leaves the remembered board behind, and the server page
      // would put it straight back on the next visit. These edits are not tab
      // arrivals (no `activeBoardTab`), so they must not run arrival presentation;
      // forgetting the board is all that is needed. A named view owns its own
      // board scope (the server skips the preference when one applies), so its
      // edits leave the preference alone. The active view is tracked in a ref
      // seeded from the server-applied view (including a personal default) and
      // updated on every apply — not read from the address bar, which the
      // arrival logic treats as the app's own echo.
      setStoredActiveBoard('');
    }

    // Debounce the fetch: cancel any pending debounced fetch and schedule a new one.
    // This prevents N concurrent server requests when the user rapidly clicks filters
    // (e.g., unselecting agents one by one). Only the final state triggers a fetch.
    if (filterFetchTimeoutRef.current) {
      clearTimeout(filterFetchTimeoutRef.current);
    }
    if (isForceRefresh) {
      // Force refresh (empty update) should fetch immediately
      void fetchTicketsRef.current(mergedFilters, 1, pageSize);
    } else {
      ++latestFetchRequestIdRef.current;
      setIsLoading(true);
      filterFetchTimeoutRef.current = setTimeout(() => {
        filterFetchTimeoutRef.current = null;
        void fetchTicketsRef.current(mergedFilters, 1, pageSize);
      }, 300);
    }
  }, [
    pageSize,
    updateURLWithFilters,
    sortBy,
    sortDirection,
    setStoredActiveBoard,
    applyBoardViewPresentation,
    boardArrivalFilters,
  ]);

  const handleSortChange = useCallback(async (columnId: string, direction: 'asc' | 'desc') => {
    const updatedFilters = {
      ...activeFilters,
      sortBy: columnId,
      sortDirection: direction,
    };
    setActiveFilters(updatedFilters);
    setSortBy(columnId);
    setSortDirection(direction);
    setCurrentPage(1);
    updateURLWithFilters(updatedFilters, 1, pageSize);
    await fetchTickets(updatedFilters, 1, pageSize, { sortBy: columnId, sortDirection: direction });
  }, [activeFilters, fetchTickets, pageSize, updateURLWithFilters]);

  // Interaction state: columns and density change freely while viewing and are
  // never persisted per user. They seed from the resolved view and are what
  // capture reads when an admin saves the board's default.
  const handleViewPresentationChange = useCallback((update: Partial<ResolvedTicketViewSettings>) => {
    setViewPresentation(current => ({ ...current, ...update }));
  }, []);

  const activeBoardIdForView = useMemo(() => (
    activeFilters.boardIds?.length === 1 ? activeFilters.boardIds[0] : activeFilters.boardId ?? null
  ), [activeFilters.boardIds, activeFilters.boardId]);

  /** Whether this tab has a stored document of its own, i.e. Reset has work to do. */
  const hasStoredDefaultForActiveTab = boardViewFor(activeBoardIdForView) !== null;

  const handleSavedViewChanged = useCallback((boardId: string | null, saved: TicketViewSettings | null) => {
    // Record what was just written so the changed dot clears immediately and a tab
    // away-and-back reproduces the saved view now, rather than only once the
    // session-cached board options expire and refetch.
    setJustSavedViews(current => ({ ...current, [boardId ?? TENANT_VIEW_KEY]: saved }));
  }, []);

  // ── Named list views ────────────────────────────────────────────────────────
  //
  // A named view sits above the board/tenant default: it is a full snapshot
  // (board scope included) that replaces the baseline group by group. The
  // generic hook owns loading, resolution (?view= → my default → baseline),
  // dirty state and persistence; this screen only says what its live state is
  // and how to put a new one on screen.
  const [columnSizing, setColumnSizing] = useState<Record<string, number> | undefined>(
    () => (initialAppliedListView?.settings.columns?.sizing
      ? { ...initialAppliedListView.settings.columns.sizing }
      : undefined)
  );

  const listViewLive = useMemo<TicketListLiveState>(() => ({
    filters: { ...activeFilters, sortBy, sortDirection },
    presentation: viewPresentation,
    pageSize,
    columnSizing,
  }), [activeFilters, sortBy, sortDirection, viewPresentation, pageSize, columnSizing]);

  const listViewKnownIds = useMemo(() => ({
    boardIds: new Set(effectiveOptions.boardOptions.map(board => board.board_id).filter((id): id is string => Boolean(id))),
    statusIds: new Set<string>(knownFilterIds.statusIds as string[]),
    priorityIds: new Set<string>(knownFilterIds.priorityIds as string[]),
    categoryIds: new Set<string>(knownFilterIds.categoryIds as string[]),
    categoryAliases: knownFilterIds.categoryAliases,
    userIds: new Set<string>(knownFilterIds.userIds as string[]),
    teamIds: initialTeams ? new Set(initialTeams.map(team => team.team_id)) : undefined,
    whereTagIds: knownFilterIds.whereTagIds,
    tags: effectiveOptions.tags ? new Set(effectiveOptions.tags.map(tag => tag.tag_text)) : undefined,
  }), [effectiveOptions.boardOptions, effectiveOptions.tags, knownFilterIds, initialTeams]);

  const ticketListViewAdapter = useMemo(() => createTicketListViewAdapter({
    neutralFilters: neutralListFilters,
    resolveBaselineForBoard: resolveViewForBoard,
    // "Default view" returns to what arriving at the current board gives you:
    // the board/tenant default, keeping the board scope the user is on.
    baseline: (live) => {
      const boardSelection: Partial<ITicketListFilters> = {
        boardId: live.filters.boardId,
        boardIds: live.filters.boardIds,
        excludeBoardIds: live.filters.excludeBoardIds,
        boardFilterState: live.filters.boardFilterState,
      };
      const boardId = live.filters.boardIds?.length === 1
        ? live.filters.boardIds[0]
        : live.filters.boardId ?? null;
      const resolved = resolveViewForBoard(boardId);
      const filters = buildBoardArrivalFilters({
        // Arriving at a board keeps "Bundled" as it is; the default view does not, or
        // switching it would never read as a change.
        baseline: { ...neutralListFilters(), bundleView: 'bundled' },
        boardSelection,
        viewFilters: validateCapturedFilters(resolved.filters, knownFilterIds, [TICKET_STATUS_FILTER_OPEN, 'all']),
      });
      return {
        filters: {
          ...filters,
          sortBy: filters.sortBy ?? 'entered_at',
          sortDirection: filters.sortDirection ?? 'desc',
        },
        presentation: resolved,
        pageSize: live.pageSize,
        columnSizing: undefined,
      };
    },
    known: listViewKnownIds,
  }), [neutralListFilters, resolveViewForBoard, knownFilterIds, listViewKnownIds]);

  const handleListViewApply = useCallback((next: TicketListLiveState, meta: { viewId: string | null }) => {
    const { invalidReportLink, reportScope, reportWhere } = activeFiltersRef.current;
    if (invalidReportLink) return;
    if (filterFetchTimeoutRef.current) {
      clearTimeout(filterFetchTimeoutRef.current);
      filterFetchTimeoutRef.current = null;
    }
    const nextSortBy = next.filters.sortBy ?? 'entered_at';
    const nextSortDirection = next.filters.sortDirection ?? 'desc';
    const filters = reportScope ? { ...next.filters, reportScope, reportWhere } : next.filters;
    setActiveFilters(filters);
    activeFiltersRef.current = filters;
    setSortBy(nextSortBy);
    setSortDirection(nextSortDirection);
    setViewPresentation(next.presentation);
    setColumnSizing(next.columnSizing);
    setCurrentPage(1);
    if (next.pageSize !== pageSize) {
      setPageSize(next.pageSize);
      // The remembered page size would otherwise pull the list straight back.
      setStoredPageSize(next.pageSize);
    }
    // One write, router-authoritative: the applied filters and the view id go
    // into the address bar together. The hook's own `?view=` write is disabled
    // (ownsUrl below) so there is never a second, competing history write for
    // the server action to race.
    activeNamedViewIdRef.current = meta.viewId;
    updateURLWithFilters(filters, 1, next.pageSize, 'replace', meta.viewId);
    focusRef.current = null;
    fullListPageRef.current = null;
    void fetchTicketsRef.current(filters, 1, next.pageSize, {
      sortBy: nextSortBy,
      sortDirection: nextSortDirection,
      focus: null,
    });
  }, [pageSize, setStoredPageSize, updateURLWithFilters]);

  const listViews = useListViews({
    adapter: ticketListViewAdapter,
    live: listViewLive,
    onApply: handleListViewApply,
    // A link that names filters wins over the user's personal default.
    urlHasExplicitState: entryUrlHasFilterOpinion.current,
    // Tickets mirror their filters into the URL; they write filters + view as a
    // single history entry rather than letting the hook append a second one.
    ownsUrl: true,
    // Loaded and resolved by the page's server component (see page.tsx): the
    // picker opens on the applied view without re-applying it, so arriving at
    // the list costs neither a views load nor a second row fetch.
    initialCollection: initialListViewCollection,
    initialAppliedView: initialAppliedListView,
  });

  const mappedAndFilteredBoards = effectiveOptions.boardOptions.map(board => ({
    ...board,
    board_id: board.board_id || '',
    board_name: board.board_name || t('bulk.move.unnamedBoard', 'Unnamed board'),
    tenant: board.tenant || currentUser.tenant || '',
    is_inactive: board.is_inactive || false,
  })).filter(board => board.board_id !== '');

  const initialBoardsForDashboard: Array<IBoard & { board_id: string; board_name: string; tenant: string; is_inactive: boolean }> = mappedAndFilteredBoards;

  if (activeFilters.invalidReportLink) {
    return <p role="alert">{t('filters.invalidReportLink', 'This report link is invalid. Open the report to get a new link.')}</p>;
  }

  return (
      <TicketingDashboard
      id="ticketing-dashboard"
      initialTickets={tickets}
      showTicketStats={showTicketStats}
      ticketStats={stats}
      canOpenReports={canOpenReports}
      loadedAt={loadedAt}
      loadedFilters={loadedFilters}
      onRefreshListForChanges={refreshListForChanges}
      onFocusOnChanges={focusOnChanges}
      focus={focus}
      initialBoards={initialBoardsForDashboard}
      initialStatuses={effectiveOptions.statusOptions}
      initialPriorities={effectiveOptions.priorityOptions}
      initialCategories={effectiveOptions.categories}
      categoryAliases={(effectiveOptions as { categoryAliases?: Record<string, string> }).categoryAliases}
      initialTags={effectiveOptions.tags || []}
      contactTagDefinitions={effectiveOptions.contactTagDefinitions}
      clientTagDefinitions={effectiveOptions.clientTagDefinitions}
      initialUsers={effectiveOptions.users}
      totalCount={totalCount}
      namedViews={namedViews}
      seatResponsibilityOffered={seatResponsibilityOffered}
      seatHandoffDirection={seatHandoffDirection}
      currentPage={currentPage}
      pageSize={pageSize}
      onPageChange={handlePageChange}
      onPageSizeChange={handlePageSizeChange}
      onFilterChange={handleFilterChange}
      filterValues={activeFilters}
      isLoadingMore={isLoading}
      user={currentUser}
      displaySettings={displaySettings}
      sortBy={sortBy}
      sortDirection={sortDirection}
      onSortChange={handleSortChange}
      renderClientDetails={renderClientDetails}
      renderContactDetails={renderContactDetails}
      initialAgentAvatarUrls={ticketMetadata.agentAvatarUrls}
      initialTeamAvatarUrls={ticketMetadata.teamAvatarUrls}
      initialTicketTags={ticketMetadata.ticketTags}
      initialTeams={initialTeams}
      canUpdateTickets={canUpdateTickets}
      workspaceReadOnly={workspaceReadOnly}
      onNavigateAway={markNavigatingAway}
        allowSlaStatusFilter={allowSlaStatusFilter}
        smartSearchAvailable={smartSearchAvailable}
        useAlgaDeskQuickAddForm={useAlgaDeskQuickAddForm}
        viewPresentation={viewPresentation}
        onViewPresentationChange={handleViewPresentationChange}
        hasStoredDefaultView={hasStoredDefaultForActiveTab}
        onSavedViewChanged={handleSavedViewChanged}
        listViews={listViews}
        columnSizing={columnSizing}
        onColumnSizingChange={setColumnSizing}
        listCallout={listCallout}
        initialFilterLocations={initialFilterLocations}
        initialFilterLocationsClientId={initialFilterLocationsClientId}
        initialFilterContactGroups={initialFilterContactGroups}
        initialBoardStats={initialBoardStats}
        initialBoardIdentities={initialBoardIdentities}
        initialCanManageViewDefaults={initialCanManageViewDefaults}
        initialTemplatePermissions={initialTemplatePermissions}
        initialAllTags={initialAllTags}
        initialTagPermissions={initialTagPermissions}
      />
  );
}
