'use client'

import Link from 'next/link';
import type { TicketStats } from '@alga-psa/types';
import { writeTicketPopulationParams } from '@alga-psa/shared/lib/ticketQuery/ticketPopulation';
import { TicketStatsStrip } from './TicketStatsStrip';
import { encodeTicketWhere } from '../lib/ticketWhereUrl';
import React, { useState, useEffect, useLayoutEffect, useCallback, useMemo, useRef } from 'react';
import { useDefaultNotificationSuppression } from '../lib/notificationSuppressionDefaults';
import { useRouter } from 'next/navigation';
import dynamic from 'next/dynamic';
import BulkBundleDialog from './BulkBundleDialog';
import { ITicket, ITicketListItem, ITicketCategory, ITicketListFilters, ITicketListViewSummary, TICKET_ASSIGNEE_ME } from '@alga-psa/types';
import { ITag } from '@alga-psa/types';
import { buildCreateTicketHref } from '../lib/createTicketRoute';
import { createTicketActionsColumn } from './ticketActionsColumn';
import BatchDuplicateTicketDialog from './ticket/BatchDuplicateTicketDialog';
import { useTicketTemplatePermissions, type TicketTemplatePermissions } from './templates/useTicketTemplatePermissions';
import { CategoryPicker } from './CategoryPicker';
import { BoardFilterPicker, NO_BOARD_VALUE } from './BoardFilterPicker';
import BoardTabStrip from './BoardTabStrip';
import BulkTicketActionBar from './BulkTicketActionBar';
import BulkHandoffDialog from './BulkHandoffDialog';
import { selectBulkHandoffTickets, type BulkHandoffTicket } from '../lib/bulkHandoff';
import type { SmartSearchResultsProps } from '@alga-psa/ui/components/SmartSearchResults';
import type { TicketSmartSearchRowMetadata } from '../lib/smartTicketSearch/types';
import {
  buildSelectedTicketDetails,
  collectSelectedTicketRows,
  createSmartSearchRunCache,
  mergeSmartSearchRunRows,
  pruneSelectedTicketIds,
  selectAllMatchingFallbackIds,
  selectAllMatchingScope,
  selectMatchingTickets,
  smartSearchRunCandidateIds,
  smartSearchRunRows,
  type SmartSearchRunCache,
} from '../lib/smartSearchSelection';
import CustomSelect, { SelectOption } from '@alga-psa/ui/components/CustomSelect';
import { Badge } from '@alga-psa/ui/components/Badge';
import { seatResponsibilityLabel } from '../lib/seatResponsibilityLabel';
import { getSeatResponsibilityFilter, setSeatResponsibilityFilter } from '../lib/ticketSeatResponsibilityFilter';
import { PrioritySelect } from '@alga-psa/ui/components/tickets/PrioritySelect';
import { Button } from '@alga-psa/ui/components/Button';
import { Checkbox } from '@alga-psa/ui/components/Checkbox';
import { Input } from '@alga-psa/ui/components/Input';
import { Switch } from '@alga-psa/ui/components/Switch';
import { Label } from '@alga-psa/ui/components/Label';
import { getTeamAvatarUrlsBatchAction } from '@alga-psa/teams/actions';
import type { PredicateGroup } from '@alga-psa/predicates';
import { useClientNames } from '@alga-psa/ui/hooks/useClientNames';
import { searchClientsForPicker } from '../actions/clientLookupActions';
import { ContactPicker } from '@alga-psa/ui/components/ContactPicker';
import { TagFilter } from '@alga-psa/ui/components/tags/TagFilter';
import { WhereTagFilter } from './WhereTagFilter';
import {
  WHERE_FILTERS,
  contactGroupChipLabel,
  getSingleClientScope,
  getWhereTagSelection,
  setWhereTagSelection,
  whereFilterChips,
  whereFiltersFor,
  type WhereContactGroupOption,
  type WhereFilterDescriptor,
  type WhereSelection,
} from '../lib/ticketWhereFilters';
import { WhereClientFilter } from './WhereClientFilter';
import { WhereLocationFilter, locationFilterLabel, type WhereLocationOption } from './WhereLocationFilter';
import { WhereContactGroupFilter } from './WhereContactGroupFilter';
import { listTicketFilterContactGroups, listTicketFilterLocations } from '../actions/clientLookupActions';
import type { TagSize } from '@alga-psa/ui/components/tags';
import { usePrintAction } from '@alga-psa/ui/components/PrintButton';
import {
  PrintOptionsDialog,
  type PrintColumnOption,
  usePrintColumnSelection,
} from '@alga-psa/ui/components/PrintOptionsDialog';
import { PrintableTable } from '@alga-psa/ui/components/PrintableTable';
import { ShareActionsMenu, type ShareAction } from '@alga-psa/ui/components/ShareActionsMenu';
import {
  LIST_FILTER_DENSITY_PRESETS,
  ListCard,
  ListFilterChips,
  ListFilterPanel,
  ListFilterRow,
  ListPage,
  ListPageActions,
  ListPageHeading,
  ListToolbarEnd,
  ListToolbarFiltersToggle,
  ListToolbarResetButton,
  ListToolbarRow,
  ListToolbarSearchInput,
  ListToolbarSurface,
  useDebouncedValue,
} from '@alga-psa/ui/components/ListToolbar';
import { useSeedTags, useTagPermissions } from '@alga-psa/tags/hooks';
import type { TagPermissions } from '@alga-psa/tags/context';
import { LabelPrintDialog } from '@alga-psa/ui/components';
import { IBoard, IClient, IContact, IUser, ITeam } from '@alga-psa/types';
import { DataTable } from '@alga-psa/ui/components/DataTable';
import { Dialog, DialogContent } from '@alga-psa/ui/components/Dialog';
import { Alert, AlertDescription } from '@alga-psa/ui/components/Alert';
import { ColumnDefinition } from '@alga-psa/types';
import {
  deleteTickets,
  moveTicketsToBoard,
} from '../actions/ticketActions';
import { getBoardTicketStatuses } from '../actions/board-actions/boardTicketStatusActions';
import { getBoardListStats, type BoardListStats } from '../actions/board-actions/boardActions';
import { fetchBundleChildrenForMaster, fetchTicketsWithPagination, getAllMatchingTicketIds, getTicketBoardIds, getTicketChangeCounts, loadTicketListItemsByIds } from '../actions/optimizedTicketActions';
import { XCircle, Clock, Download, Upload, ChevronDown, Printer, Settings2, Filter, Sparkles, UserCheck } from 'lucide-react';
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem } from '@alga-psa/ui/components/DropdownMenu';
import { ReflectionContainer } from '@alga-psa/ui/ui-reflection/ReflectionContainer';
import { withDataAutomationId } from '@alga-psa/ui/ui-reflection/withDataAutomationId';
import { useCapability, useRangeSelection } from '@alga-psa/ui/hooks';
import type { TicketingDisplaySettings } from '../actions/ticketDisplaySettings';
import { toast } from 'react-hot-toast';
import { handleError, isActionMessageError, isActionPermissionError, getErrorMessage } from '@alga-psa/ui/lib/errorHandling';
import { createTicketColumns, TICKET_COLUMNS } from '@alga-psa/tickets/lib';
import BoardHeader from './BoardHeader';
import TicketViewMenu from './TicketViewMenu';
import {
  captureTicketViewSettings,
  ticketViewDiffersFromSaved,
  TICKET_VIEW_DENSITY_DEFAULT,
  TICKET_VIEW_DENSITY_STEP,
  type ResolvedTicketViewSettings,
  type TicketViewSettings,
} from '../lib/ticketViewSettings';
import {
  clearBoardDefaultView,
  getBoardIdentities,
  saveBoardDefaultView,
  type BoardIdentity,
} from '../actions/board-actions/boardActions';
import {
  canManageTicketViewDefaults,
  updateTicketingDisplaySettings,
} from '../actions/ticketDisplaySettings';
import Spinner from '@alga-psa/ui/components/Spinner';
import { ShortcutActiveRegion, usePageCreateShortcut } from '@alga-psa/ui/keyboard-shortcuts';
import { ChangedSinceLoad } from '../lib/changedSinceLoad';
import { handleTicketListChangeForDashboard } from '../lib/liveTicketChangeWiring';
import { useTicketListChanges } from '../hooks/useTicketListChanges';
import type { TicketListChange } from '../lib/listChangeFilters';

import QuickAddCategory from './QuickAddCategory';
import MultiUserAndTeamPicker, { type MultiUserAndTeamPickerUser } from '@alga-psa/ui/components/MultiUserAndTeamPicker';
import { getUserAvatarUrlsBatchAction } from '@alga-psa/user-composition/actions';
import { DatePicker } from '@alga-psa/ui/components/DatePicker';
import { useDrawer } from '@alga-psa/ui';
import {
  getAllActiveContacts,
  getClientById,
  getContactByContactNameId,
  getContactsByClient,
} from '../actions/clientLookupActions';
import { clientRowAllows, contactFilterUpdateForClientChange } from '../lib/ticketFilterUtils';
import { useTranslation, useFormatters } from '@alga-psa/ui/lib/i18n/client';
import {
  buildTicketStatusFilterOptions,
  isTicketStatusOpenFilter,
  TICKET_STATUS_FILTER_OPEN,
  type TicketStatusFilterOption,
} from '../lib/ticketStatusFilter';
import {
  boardIdFromTabId,
  boardTabId,
  boardTabSelection,
  buildBoardSelectionFilterUpdate,
  resolveActiveBoardId,
  buildBoardTabs,
  type BoardTabDescriptor,
} from '../lib/boardTabs';
import type { TicketFilterChangeOptions } from '../lib/ticketFilterChange';
import { useTicketsRouteState } from './TicketsRouteProvider';
import TicketNotificationSuppressionControl, {
  type TicketNotificationSuppressionValue,
} from './ticket/TicketNotificationSuppressionControl';

type AnySmartSearchResultsProps = SmartSearchResultsProps<unknown, Record<string, unknown>, unknown>;

const EnterpriseSmartSearchResults = dynamic(
  () => import('@enterprise/components/smartSearch/SmartSearchResults').then(
    (mod) => mod.SmartSearchResults as unknown as React.ComponentType<AnySmartSearchResultsProps>
  ),
  { ssr: false, loading: () => null }
);

function SmartSearchResults<TScope, TRow extends object, TMetadata>(
  props: SmartSearchResultsProps<TScope, TRow, TMetadata>
) {
  return <EnterpriseSmartSearchResults {...(props as unknown as AnySmartSearchResultsProps)} />;
}

interface TicketingDashboardProps {
  id?: string;
  initialTickets: ITicketListItem[];
  loadedAt: number;
  loadedFilters: Partial<ITicketListFilters>;
  onRefreshListForChanges: () => Promise<boolean>;
  initialBoards: IBoard[];
  initialStatuses: TicketStatusFilterOption[];
  initialPriorities: SelectOption[];
  initialCategories: ITicketCategory[];
  /**
   * R9 alias map alongside `initialCategories` when that list is the de-duplicated
   * one (another board's copy of a standard category → the kept representative).
   * Lets the category subtitle resolve a ticket's own board-specific category id.
   */
  categoryAliases?: Readonly<Record<string, string>>;
  initialTags?: ITag[];
  /** Contact / client tag definitions for the Requester tags / Client tags filters. */
  contactTagDefinitions?: ITag[];
  clientTagDefinitions?: ITag[];
  initialUsers?: MultiUserAndTeamPickerUser[];
  totalCount: number;
  /** Named views of the list (with their counts) the server offers this caller. Absent for callers with none. */
  namedViews?: ITicketListViewSummary[];
  /** The reader is offered the responsibility column and filter. Absent: the list has neither. */
  seatResponsibilityOffered?: boolean;
  /** The bulk handoff the reader is offered: MSP staff hand to client IT, a seat technician hands to the MSP. Absent: none. */
  seatHandoffDirection?: 'client_it' | 'msp';
  currentPage: number;
  pageSize: number;
  onPageChange: (page: number) => void;
  onPageSizeChange: (pageSize: number) => void;
  onFilterChange: (update: Partial<ITicketListFilters>, options?: TicketFilterChangeOptions) => void;
  filterValues: Partial<ITicketListFilters>;
  showTicketStats?: boolean;
  ticketStats?: TicketStats;
  canOpenReports?: boolean;
  isLoadingMore: boolean;
  user?: IUser;
  displaySettings?: TicketingDisplaySettings;
  sortBy?: string;
  sortDirection?: 'asc' | 'desc';
  onSortChange: (sortBy: string, sortDirection: 'asc' | 'desc') => void;
  renderClientDetails?: (args: { id: string; client: IClient }) => React.ReactNode;
  renderContactDetails?: (args: { id: string; contact: IContact; clients: IClient[]; userId?: string }) => React.ReactNode;
  initialAgentAvatarUrls?: Record<string, string | null>;
  initialTeamAvatarUrls?: Record<string, string | null>;
  initialTicketTags?: Record<string, ITag[]>;
  initialTeams?: ITeam[];
  canUpdateTickets?: boolean;
  /**
   * The co-managed workspace is ended or lapsed: reads stay, every create/copy/delete control is withdrawn.
   * Separate from `canUpdateTickets`, which only gates edits of existing rows.
   */
  workspaceReadOnly?: boolean;
  /**
   * Called immediately before any route change out of the list, so the container
   * can stop mirroring filter state into the URL. A write that lands while the
   * push is in flight replaces the entry the router just made and bounces the
   * user back to the list.
   */
  onNavigateAway?: () => void;
  allowSlaStatusFilter?: boolean;
  /** Decided by the page's server component: every smart search gate passed for this caller. */
  smartSearchAvailable?: boolean;
  useAlgaDeskQuickAddForm?: boolean;
  /**
   * The resolved board→tenant→catalog view. Owned by the container so that
   * applying a board's default view layers into the one merge path that already
   * produces a single fetch per navigation, instead of becoming a second effect.
   */
  viewPresentation?: ResolvedTicketViewSettings;
  onViewPresentationChange?: (update: Partial<ResolvedTicketViewSettings>) => void;
  /** The resolved baseline for the active tab, for the "differs from saved" dot. */
  savedViewSettings?: TicketViewSettings | null;
  /** True when this tab has a stored document of its own (Reset has work to do). */
  hasStoredDefaultView?: boolean;
  onSavedViewChanged?: (boardId: string | null, saved: TicketViewSettings | null) => void;
  /**
   * Named-view picker, rendered beside the View menu (the container owns its state).
   * It is given the search box's live text: the container's `searchQuery` lags it by
   * the debounce and is empty during a smart search.
   */
  renderListViewPicker?: (searchText: string) => React.ReactNode;
  /** Controlled column widths for the ticket table (named views capture and apply them). */
  columnSizing?: Record<string, number>;
  onColumnSizingChange?: (columnSizing: Record<string, number>) => void;
  /** App-owned slot rendered between the board tabs and the list. */
  listCallout?: React.ReactNode;
  /**
   * Toolbar and header lookups the page's server component already made. Each
   * one that arrives skips its mount-time server action; each one that does not
   * is fetched here exactly as before. Refreshes (a filter change, a tag edit)
   * are unaffected.
   */
  initialFilterLocations?: WhereLocationOption[];
  /** The client the server loaded the locations for (null = tenant-wide). */
  initialFilterLocationsClientId?: string | null;
  /** The contact group filter's options, loaded for the same client as the locations. */
  initialFilterContactGroups?: WhereContactGroupOption[];
  initialBoardStats?: Record<string, BoardListStats> | null;
  initialBoardIdentities?: BoardIdentity[] | null;
  /** Presentation gate on the save/reset view items; the actions enforce it too. */
  initialCanManageViewDefaults?: boolean;
  initialTemplatePermissions?: TicketTemplatePermissions | null;
  initialAllTags?: ITag[] | null;
  initialTagPermissions?: TagPermissions | null;
}


const EMPTY_TAG_DEFINITIONS: ITag[] = [];
const EMPTY_STRING_ARRAY: string[] = [];
// Density lives in the view-settings layer now (board -> tenant -> default), so
// the step and default are read from there rather than re-declared here.
const TICKET_LIST_DENSITY_STEP = TICKET_VIEW_DENSITY_STEP;
const TICKET_LIST_DENSITY_DEFAULT = TICKET_VIEW_DENSITY_DEFAULT;
const TICKET_PRINT_FALLBACK_PAGE_SIZE = 500;

const normalizeTicketListDensityLevel = (value: number): number => {
  const clamped = Math.min(100, Math.max(0, value));
  return Math.round(clamped / TICKET_LIST_DENSITY_STEP) * TICKET_LIST_DENSITY_STEP;
};

// Indexed by zoom/10; `[&>td_*]:!text-[Xpx]` forces descendant elements to follow the row font-size.
// `tagSize` scales tag padding/gap/icons (font already tracks the row override); sm for the compact
// half, md for the spacious half — md matches the look tags have at the spacious end today.
// These MUST be literal strings so Tailwind's scanner generates the arbitrary utilities — do not
// build them via interpolation.
// The filter band's padding, gap and control size per density step live with the shared list toolbar
// (LIST_FILTER_DENSITY_PRESETS); this table keeps the ticket-specific body and row sizing, same index.
const TICKET_LIST_DENSITY_PRESETS: ReadonlyArray<{
  tableRowDensity: string;
  tagSize: TagSize;
}> = [
  { tableRowDensity: '[&>td]:!py-[max(1px,calc(var(--ui-space-list-row)-10px))] [&>td]:!text-[11px] [&>td_*]:!text-[11px]', tagSize: 'sm' },
  { tableRowDensity: '[&>td]:!py-[max(2px,calc(var(--ui-space-list-row)-8px))] [&>td]:!text-[12px] [&>td_*]:!text-[12px]', tagSize: 'sm' },
  { tableRowDensity: '[&>td]:!py-[max(3px,calc(var(--ui-space-list-row)-6px))] [&>td]:!text-[12px] [&>td_*]:!text-[12px]', tagSize: 'sm' },
  { tableRowDensity: '[&>td]:!py-[calc(var(--ui-space-list-row)-4px)] [&>td]:!text-[13px] [&>td_*]:!text-[13px]', tagSize: 'sm' },
  { tableRowDensity: '[&>td]:!py-[calc(var(--ui-space-list-row)-2px)] [&>td]:!text-[13px] [&>td_*]:!text-[13px]', tagSize: 'sm' },
  { tableRowDensity: '[&>td]:!py-list-row [&>td]:!text-[14px] [&>td_*]:!text-[14px]', tagSize: 'md' },
  { tableRowDensity: '[&>td]:!py-[calc(var(--ui-space-list-row)+2px)] [&>td]:!text-[14px] [&>td_*]:!text-[14px]', tagSize: 'md' },
  { tableRowDensity: '[&>td]:!py-[calc(var(--ui-space-list-row)+4px)] [&>td]:!text-[15px] [&>td_*]:!text-[15px]', tagSize: 'md' },
  { tableRowDensity: '[&>td]:!py-[calc(var(--ui-space-list-row)+8px)] [&>td]:!text-[15px] [&>td_*]:!text-[15px]', tagSize: 'md' },
  { tableRowDensity: '[&>td]:!py-[calc(var(--ui-space-list-row)+12px)] [&>td]:!text-[16px] [&>td_*]:!text-[16px]', tagSize: 'md' },
  { tableRowDensity: '[&>td]:!py-[calc(var(--ui-space-list-row)+16px)] [&>td]:!text-[17px] [&>td_*]:!text-[17px]', tagSize: 'md' },
];

// Module scope has no hook to read the app locale from, so the printing helpers
// take it as an argument rather than defaulting to the browser's.
type FormatDate = (date: Date | string, options?: Intl.DateTimeFormatOptions) => string;

function formatPrintDate(value: string | null | undefined, locale: string): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString(locale, { month: 'short', day: 'numeric', year: 'numeric' });
}

// Printed timestamps keep a NAMED month (the language's job) but take their
// 12/24h clock from the country, so they route through the central formatter.
function formatPrintDateTime(value: string | null | undefined, formatDate: FormatDate): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return formatDate(date, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function getTicketColumnValue(ticket: ITicketListItem, dataIndex: string | string[]): unknown {
  const path = Array.isArray(dataIndex) ? dataIndex : [dataIndex];
  return path.reduce<unknown>((value, key) => (
    value && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined
  ), ticket);
}

function formatTicketPrintValue(value: unknown, formatDate: FormatDate): string {
  if (value === null || value === undefined || value === '') return '';
  if (value instanceof Date) {
    return formatDate(value, {
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
  }
  if (Array.isArray(value)) return value.filter(Boolean).join(', ');
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

const TicketingDashboard: React.FC<TicketingDashboardProps> = ({
  id = 'ticketing-dashboard',
  initialTickets,
  loadedAt,
  loadedFilters,
  onRefreshListForChanges,
  initialBoards,
  initialStatuses,
  initialPriorities,
  initialCategories,
  categoryAliases,
  initialTags = [],
  initialUsers = [],
  totalCount,
  namedViews: namedViewsByServer,
  seatResponsibilityOffered: seatResponsibilityOfferedByServer = false,
  seatHandoffDirection: seatHandoffDirectionByServer,
  currentPage,
  pageSize,
  onPageChange,
  onPageSizeChange,
  onFilterChange,
  filterValues,
  showTicketStats,
  ticketStats,
  canOpenReports,
  isLoadingMore,
  user,
  displaySettings,
  sortBy = 'entered_at',
  sortDirection = 'desc',
  onSortChange,
  renderClientDetails,
  renderContactDetails,
  initialAgentAvatarUrls = {},
  initialTeamAvatarUrls = {},
  initialTicketTags = {},
  contactTagDefinitions = EMPTY_TAG_DEFINITIONS,
  clientTagDefinitions = EMPTY_TAG_DEFINITIONS,
  initialTeams = [],
  canUpdateTickets = true,
  workspaceReadOnly = false,
  onNavigateAway,
  allowSlaStatusFilter = true,
  smartSearchAvailable = false,
  useAlgaDeskQuickAddForm = false,
  viewPresentation,
  onViewPresentationChange,
  savedViewSettings,
  hasStoredDefaultView = false,
  onSavedViewChanged,
  renderListViewPicker,
  columnSizing,
  onColumnSizingChange,
  listCallout,
  initialFilterLocations,
  initialFilterLocationsClientId = null,
  initialFilterContactGroups,
  initialBoardStats,
  initialBoardIdentities,
  initialCanManageViewDefaults,
  initialTemplatePermissions,
  initialAllTags,
  initialTagPermissions,
}) => {
  const BUNDLE_VIEW_STORAGE_KEY = 'tickets_bundle_view';
  const router = useRouter();
  const { t } = useTranslation('features/tickets');
  const changeStateRef = useRef(new ChangedSinceLoad());
  const boardTrackingSinceRef = useRef(loadedAt);
  const recoveryRunningRef = useRef(false);
  const recoveryRequestedRef = useRef(false);
  const recoverChangesRef = useRef<(() => void) | null>(null);
  const [, setChangeRevision] = useState(0);
  useLayoutEffect(() => {
    changeStateRef.current.load(initialTickets.flatMap(ticket => ticket.ticket_id ? [ticket.ticket_id] : []), loadedFilters, user?.user_id ?? '', loadedAt);
    setChangeRevision(value => value + 1);
  }, [initialTickets, loadedAt, loadedFilters, user?.user_id]);
  const receiveTicketChange = useCallback((event: TicketListChange) => {
    handleTicketListChangeForDashboard(event, changeStateRef.current, loadedFilters.searchQuery ?? '',
      () => setChangeRevision(value => value + 1), () => recoverChangesRef.current?.());
  }, [loadedFilters.searchQuery]);
  const recoverTicketChanges = useCallback(async (_outageStartedAt: number) => {
    if (recoveryRunningRef.current) {
      recoveryRequestedRef.current = true;
      return;
    }
    recoveryRunningRef.current = true;
    const requestedSnapshot = changeStateRef.current.getSnapshot();
    try {
      const result = await getTicketChangeCounts(
        loadedFilters as ITicketListFilters,
        initialTickets.flatMap(ticket => ticket.ticket_id ? [ticket.ticket_id] : []),
        loadedAt,
        boardTrackingSinceRef.current,
      );
      if (isActionMessageError(result) || isActionPermissionError(result)) return;
      changeStateRef.current.setFallbackSnapshot({
        since: loadedAt, asOf: result.asOf,
        newCount: result.newCount, updatedCount: result.updatedCount, boards: result.boards,
        boardLatestAt: result.boardLatestAt,
        updatedTicketIds: initialTickets.flatMap((ticket, index) => result.loadedChanged[index] && ticket.ticket_id ? [ticket.ticket_id] : []),
      }, requestedSnapshot.generation);
      setChangeRevision(value => value + 1);
    } catch (error) {
      console.warn('Ticket change counts recovery failed:', error);
    } finally {
      recoveryRunningRef.current = false;
      if (recoveryRequestedRef.current) {
        recoveryRequestedRef.current = false;
        recoverChangesRef.current?.();
      }
    }
  }, [loadedAt, loadedFilters, initialTickets]);
  recoverChangesRef.current = () => { void recoverTicketChanges(loadedAt); };
  useTicketListChanges(user?.tenant, receiveTicketChange, {
    onUnavailable: recoverTicketChanges,
    onRecovered: recoverTicketChanges,
  });
  useEffect(() => {
    if (changeStateRef.current.hasFallback()) void recoverTicketChanges(loadedAt);
  }, [loadedAt, loadedFilters, recoverTicketChanges]);
  const changeCounts = changeStateRef.current.getCounts();
  const changedBoardIds = changeStateRef.current.boards();
  const refreshChangedTickets = useCallback(async () => {
    await onRefreshListForChanges();
  }, [onRefreshListForChanges]);
  // The server offers the responsibility column, filter and seat views; the capability is the client's own kill
  // switch over them, so a closed capability shows none of the seat list UI whatever the payload carries.
  const { enabled: seatServed } = useCapability('co-managed-seat');
  const seatResponsibilityOffered = seatServed && seatResponsibilityOfferedByServer;
  const namedViews = seatServed ? namedViewsByServer : undefined;
  const seatHandoffDirection = seatServed ? seatHandoffDirectionByServer : undefined;
  // These followed the browser locale, so a German UI printed American dates.
  const { locale, dateFormat, formatDate } = useFormatters();
  // Offer the provider what the page loaded on the server, before anything in
  // this subtree can ask for it — then pre-fetch tag permissions as before, so
  // a screen that was given nothing behaves exactly as it did.
  useSeedTags(initialAllTags, initialTagPermissions ? { ticket: initialTagPermissions } : undefined);
  // Pre-fetch tag permissions to prevent individual API calls
  useTagPermissions(['ticket']);

  const [tickets, setTickets] = useState<ITicketListItem[]>(initialTickets);
  const [isPrintLabelsOpen, setIsPrintLabelsOpen] = useState(false);
  const {
    selectedTicketIds,
    setSelectedTicketIds,
    setFilters: setTicketsRouteFilters,
    setTotalCount: setTicketsRouteTotalCount,
    setSelectedTicketDetails: setTicketsRouteSelectedTicketDetails,
    setSelectedTicketsSharedBoardId: setTicketsRouteSelectedTicketsSharedBoardId,
    setIsResolvingSelectedBoards: setTicketsRouteIsResolvingSelectedBoards,
    setPriorityOptions: setTicketsRoutePriorityOptions,
  } = useTicketsRouteState();
  const [allMatchingMode, setAllMatchingMode] = useState(false);
  // Boards resolved on demand for selected tickets that aren't on the current page
  // (paginate-then-select / select-all-matching). Maps ticket_id -> board_id (or null).
  const [offPageBoardById, setOffPageBoardById] = useState<Record<string, string | null>>({});
  const [visibleTicketIds, setVisibleTicketIds] = useState<string[]>([]);
  const currentUser = user || null;
  const { openDrawer, replaceDrawer } = useDrawer();
  const [isBulkDeleteDialogOpen, setIsBulkDeleteDialogOpen] = useState(false);
  const [batchDuplicateSourceId, setBatchDuplicateSourceId] = useState<string | null>(null);
  const [isBundleDialogOpen, setIsBundleDialogOpen] = useState(false);
  const [isBulkDeleting, setIsBulkDeleting] = useState(false);
  const [bulkDeleteErrors, setBulkDeleteErrors] = useState<Array<{ ticketId: string; message: string }>>([]);
  const [isBulkHandoffOpen, setIsBulkHandoffOpen] = useState(false);
  const [isBulkMoveDialogOpen, setIsBulkMoveDialogOpen] = useState(false);
  const [isBulkMoving, setIsBulkMoving] = useState(false);
  const [bulkMoveErrors, setBulkMoveErrors] = useState<Array<{ ticketId: string; message: string }>>([]);
  const [selectedDestinationBoardId, setSelectedDestinationBoardId] = useState<string>('');
  const [destinationBoardStatuses, setDestinationBoardStatuses] = useState<SelectOption[]>([]);
  const [selectedDestinationStatusId, setSelectedDestinationStatusId] = useState<string>('');
  const [isLoadingDestinationStatuses, setIsLoadingDestinationStatuses] = useState(false);
  const [destinationStatusError, setDestinationStatusError] = useState<string>('');
  const defaultNotificationSuppression = useDefaultNotificationSuppression();
  const [bulkMoveNotificationSuppression, setBulkMoveNotificationSuppression] =
    useState<TicketNotificationSuppressionValue>(() => defaultNotificationSuppression());
  const [additionalAgentAvatarUrls, setAdditionalAgentAvatarUrls] = useState<Record<string, string | null>>(initialAgentAvatarUrls);
  const [teamAvatarUrls, setTeamAvatarUrls] = useState<Record<string, string | null>>(initialTeamAvatarUrls);
  // Smart Search metadata has a separate lifetime from ordinary-list metadata.
  // The ordinary stores remain available when the user exits search, while each
  // search run starts with an empty authorized projection and accumulates batches.
  const [smartSearchMetadata, setSmartSearchMetadata] = useState<TicketSmartSearchRowMetadata>(() => ({
    agentAvatarUrls: {},
    teamAvatarUrls: {},
    ticketTags: {},
  }));
  const smartSearchMetadataRef = useRef(smartSearchMetadata);
  const [printTickets, setPrintTickets] = useState<ITicketListItem[] | null>(null);
  const [isPrintOptionsOpen, setIsPrintOptionsOpen] = useState(false);

  const [boards] = useState<IBoard[]>(initialBoards);
  const [categories, setCategories] = useState<ITicketCategory[]>(initialCategories);
  const [rawStatusOptions] = useState<TicketStatusFilterOption[]>(initialStatuses);
  const [priorityOptions] = useState<SelectOption[]>(initialPriorities);
  
  // LEVERAGE: pattern datatable-filter-paging — largest instance of the list-query state machine
  // (filter state + debounced search + reset-page + manual fetch); see docs/plans/leverage-ledger.md
  // Filter values derived from props (single source of truth is Container's activeFilters)
  const selectedBoards = useMemo(() => {
    if (filterValues.boardIds && filterValues.boardIds.length > 0) {
      return filterValues.boardIds;
    }
    // Fall back to the legacy single-board field (e.g. deep links)
    return filterValues.boardId ? [filterValues.boardId] : EMPTY_STRING_ARRAY;
  }, [filterValues.boardIds, filterValues.boardId]);
  const excludedBoards = useMemo(() =>
    filterValues.excludeBoardIds && filterValues.excludeBoardIds.length > 0
      ? filterValues.excludeBoardIds
      : EMPTY_STRING_ARRAY,
    [filterValues.excludeBoardIds]
  );
  // Single board id for board-scoped UI (status options, quick-add prefill) — only
  // meaningful when exactly one real board is selected.
  const selectedBoard = selectedBoards.length === 1 && selectedBoards[0] !== NO_BOARD_VALUE
    ? selectedBoards[0]
    : null;
  useLayoutEffect(() => {
    if (!selectedBoard) return;
    changeStateRef.current.acknowledgeBoard(selectedBoard, Date.now());
    setChangeRevision(value => value + 1);
  }, [selectedBoard]);
  const selectedContact = filterValues.contactId ?? null;
  const selectedStatus = filterValues.statusId ?? TICKET_STATUS_FILTER_OPEN;
  const selectedPriority = filterValues.priorityId ?? 'all';
  const selectedCategories = useMemo(() => {
    if (filterValues.categoryIds && filterValues.categoryIds.length > 0) {
      return filterValues.categoryIds;
    }
    // Fall back to the legacy single-category field (e.g. deep links)
    return filterValues.categoryId ? [filterValues.categoryId] : EMPTY_STRING_ARRAY;
  }, [filterValues.categoryIds, filterValues.categoryId]);
  const excludedCategories = useMemo(() =>
    filterValues.excludeCategoryIds && filterValues.excludeCategoryIds.length > 0
      ? filterValues.excludeCategoryIds
      : EMPTY_STRING_ARRAY,
    [filterValues.excludeCategoryIds]
  );
  const [isQuickAddCategoryOpen, setIsQuickAddCategoryOpen] = useState(false);
  const boardFilterState = filterValues.boardFilterState ?? 'active';

  // Search query needs local state for responsive typing, debounced before emitting
  const [searchQuery, setSearchQuery] = useState<string>(filterValues.searchQuery ?? '');

  // Smart search (enterprise): Enter or the Smart search button switches the box
  // into Jev mode over the chip-filtered set. Deliberately not URL-mirrored so a
  // reload never spends tokens. `scope` is the candidate set captured when the
  // run started and is the only scope the active run ever enumerates, hydrates,
  // prints, or selects over; `filtersKey` is the same chip set as a string, so a
  // later chip change can offer a rerun instead of silently rerunning.
  const [smartSearch, setSmartSearch] = useState<{
    active: boolean;
    query: string;
    runToken: number;
    filtersKey: string;
    scope: ITicketListFilters | null;
  }>({
    active: false,
    query: '',
    runToken: 0,
    filtersKey: '',
    scope: null,
  });

  // Rows the current smart search run has streamed, keyed by id. The ordinary
  // paginated list never holds a streamed off-page row, so this is the
  // authoritative source for bulk actions, the bundle master picker, and
  // printing while smart mode is active. Scoped to one run: a rerun clears it
  // and a stale report from a superseded run is discarded, so board A's rows
  // never leak into board B's candidate set.
  const smartSearchGenerationRef = useRef(0);
  const [smartSearchRunCache, setSmartSearchRunCache] = useState<SmartSearchRunCache<ITicketListItem>>(
    () => createSmartSearchRunCache<ITicketListItem>(String(smartSearch.runToken), smartSearchGenerationRef.current)
  );

  // Assignee filter values from props
  const selectedAssignees = filterValues.assignedToIds ?? EMPTY_STRING_ARRAY;
  const selectedTeams = filterValues.assignedTeamIds ?? EMPTY_STRING_ARRAY;
  // "Me" is stored as the TICKET_ASSIGNEE_ME sentinel and resolved to the viewer only when the filter compiles to SQL.
  const assigneePinnedOptions = useMemo(
    () => [{ value: TICKET_ASSIGNEE_ME, label: t('filters.me', 'Me'), icon: <UserCheck className="w-4 h-4" /> }],
    [t],
  );
  const includeUnassigned = filterValues.includeUnassigned ?? false;
  const [teams] = useState<ITeam[]>(initialTeams);

  // Due date filter values from props
  const selectedDueDateFilter = filterValues.dueDateFilter ?? 'all';
  const dueDateFilterValue = useMemo(() => {
    const dateStr = filterValues.dueDateFrom || filterValues.dueDateTo;
    return dateStr ? new Date(dateStr) : undefined;
  }, [filterValues.dueDateFrom, filterValues.dueDateTo]);
  const selectedResponseState = (filterValues.responseState ?? 'all') as 'awaiting_client' | 'awaiting_internal' | 'none' | 'all';
  const selectedSlaStatus = allowSlaStatusFilter ? (filterValues.slaStatusFilter ?? 'all') : 'all';
  const bundleView = (filterValues.bundleView ?? 'bundled') as 'bundled' | 'individual';

  const [clientFilterState, setClientFilterState] = useState<'active' | 'inactive' | 'all'>('active');
  const [clientTypeFilter, setClientTypeFilter] = useState<'all' | 'company' | 'individual'>('all');

  // Gates the row menu's "Create template from ticket" item; the server action is authoritative.
  const templatePermissions = useTicketTemplatePermissions(initialTemplatePermissions);

  // The only way out of this route. Announcing the departure *before* the push
  // is the point: the container mirrors filter state into the URL, and a write
  // that lands while the push is still in flight replaces the entry the router
  // just made — which is what made a freshly-opened ticket snap back to the list.
  const navigateAwayTo = useCallback((href: string) => {
    onNavigateAway?.();
    router.push(href);
  }, [onNavigateAway, router]);

  // Create-ticket is a routed modal now (keeps the rich-text editor out of this route's
  // bundle). Navigate instead of rendering QuickAddTicket inline; the route renders the
  // dialog (intercepted as an overlay over the list) and refreshes the list on success.
  const openQuickAddTicket = useCallback(
    () => navigateAwayTo(buildCreateTicketHref({ isAlgaDeskMode: useAlgaDeskQuickAddForm })),
    [navigateAwayTo, useAlgaDeskQuickAddForm],
  );
  usePageCreateShortcut(openQuickAddTicket, { enabled: !workspaceReadOnly });

  // Tag filter values from props
  const selectedTags = filterValues.tags ?? EMPTY_STRING_ARRAY;
  const selectedWhere = filterValues.where;
  const selectedSeatResponsibility = seatResponsibilityOffered ? getSeatResponsibilityFilter(selectedWhere) : null;
  const ticketTagsRef = useRef<Record<string, ITag[]>>(initialTicketTags);
  const [allUniqueTags, setAllUniqueTags] = useState<ITag[]>(initialTags || []);
  // `where` tag filters (Requester tags / Client tags) come from the descriptor table.
  const whereTagDefinitions = useMemo(
    () => ({ 'contact.tags': contactTagDefinitions, 'client.tags': clientTagDefinitions }),
    [contactTagDefinitions, clientTagDefinitions],
  );
  const hasWhereTagFilters = WHERE_FILTERS.some((d) => getWhereTagSelection(selectedWhere, d.path) !== null);
  const whereTagFilterCount = WHERE_FILTERS.filter((d) => getWhereTagSelection(selectedWhere, d.path) !== null).length;
  // The client row: names for its chips come from one batched id lookup, and "Any of" exactly one
  // client scopes the contact and location options (anything else leaves them tenant-wide).
  const clientRow = getWhereTagSelection(selectedWhere, 'client.id');
  const clientRowIds = clientRow?.ids ?? EMPTY_STRING_ARRAY;
  const clientNames = useClientNames(clientRowIds, searchClientsForPicker);
  const scopedClientId = getSingleClientScope(selectedWhere);

  // The filtered client's locations and contact groups, or the tenant's grouped by client when no
  // client narrows the list. Both Location filters share the one list.
  const [whereLocationOptions, setWhereLocationOptions] = useState<WhereLocationOption[]>(initialFilterLocations ?? []);
  const [whereContactGroupOptions, setWhereContactGroupOptions] = useState<WhereContactGroupOption[]>(initialFilterContactGroups ?? []);
  // The scope the server's options are for, while they are still what state
  // holds. Cleared on the first fetch of our own, so coming back to that scope
  // loads it again rather than showing another client's locations.
  const serverLocationScopeRef = useRef<string | null | undefined>(
    initialFilterLocations ? initialFilterLocationsClientId : undefined
  );
  useEffect(() => {
    if (serverLocationScopeRef.current !== undefined && serverLocationScopeRef.current === scopedClientId) {
      return;
    }
    serverLocationScopeRef.current = undefined;
    let cancelled = false;
    (async () => {
      try {
        const rows = await listTicketFilterLocations(scopedClientId);
        // The options are informational: anything other than a list leaves the control empty
        // rather than failing the toolbar.
        if (!cancelled) setWhereLocationOptions(Array.isArray(rows) ? rows : []);
      } catch (error) {
        console.error('Error loading the ticket location filter options:', error);
        if (!cancelled) setWhereLocationOptions([]);
      }
      try {
        const rows = await listTicketFilterContactGroups(scopedClientId);
        if (!cancelled) setWhereContactGroupOptions(Array.isArray(rows) ? rows : []);
      } catch (error) {
        console.error('Error loading the ticket contact group filter options:', error);
        if (!cancelled) setWhereContactGroupOptions([]);
      }
    })();
    return () => { cancelled = true; };
  }, [scopedClientId]);
  const whereLocationLabelById = useMemo(
    () => new Map(whereLocationOptions.map((option) => [option.location_id, locationFilterLabel(option)])),
    [whereLocationOptions],
  );
  const whereContactGroupLabelById = useMemo(
    () => new Map(whereContactGroupOptions.map((option) => [option.group_id, contactGroupChipLabel(option)])),
    [whereContactGroupOptions],
  );
  const [tagsVersion, setTagsVersion] = useState(0); // Used to force re-render when tags are fetched

  const isFiltered = useMemo(() => {
    return selectedBoards.length > 0 ||
      excludedBoards.length > 0 ||
      selectedContact !== null ||
      selectedStatus !== TICKET_STATUS_FILTER_OPEN ||
      selectedPriority !== 'all' ||
      selectedCategories.length > 0 ||
      excludedCategories.length > 0 ||
      searchQuery !== '' ||
      selectedTags.length > 0 ||
      hasWhereTagFilters ||
      selectedAssignees.length > 0 ||
      selectedTeams.length > 0 ||
      includeUnassigned ||
      selectedDueDateFilter !== 'all' ||
      selectedResponseState !== 'all' ||
      (allowSlaStatusFilter && selectedSlaStatus !== 'all');
  }, [selectedBoards, excludedBoards, selectedContact, selectedStatus, selectedPriority, selectedCategories, excludedCategories, searchQuery, selectedTags, selectedAssignees, selectedTeams, includeUnassigned, selectedDueDateFilter, selectedResponseState, allowSlaStatusFilter, selectedSlaStatus, hasWhereTagFilters]);

  // Count of active filter groups (excludes the always-visible search box) — drives
  // the "Filters" button badge in the candidate #1 collapsed toolbar.
  const activeFilterCount = useMemo(() => {
    let n = 0;
    if (selectedBoards.length > 0 || excludedBoards.length > 0) n++;
    if (selectedContact !== null) n++;
    if (selectedAssignees.length > 0 || selectedTeams.length > 0 || includeUnassigned) n++;
    if (selectedStatus !== TICKET_STATUS_FILTER_OPEN) n++;
    if (selectedResponseState !== 'all') n++;
    if (selectedPriority !== 'all') n++;
    if (selectedDueDateFilter !== 'all') n++;
    if (allowSlaStatusFilter && selectedSlaStatus !== 'all') n++;
    if (selectedCategories.length > 0 || excludedCategories.length > 0) n++;
    if (selectedTags.length > 0) n++;
    n += whereTagFilterCount;
    return n;
  }, [selectedBoards, excludedBoards, selectedContact, selectedAssignees, selectedTeams, includeUnassigned, selectedStatus, selectedResponseState, selectedPriority, selectedDueDateFilter, allowSlaStatusFilter, selectedSlaStatus, selectedCategories, excludedCategories, selectedTags, whereTagFilterCount]);

  // Candidate #1 toolbar: the picker controls collapse behind a "Filters" button.
  const [showFilters, setShowFilters] = useState(false);

  // Options for the contact filter, cross-linked to the client filter: a
  // selected client narrows them to that client's contacts (including inactive
  // ones, since old tickets point at them), and with no client every active
  // contact in the tenant is selectable.
  const [contactOptions, setContactOptions] = useState<IContact[]>([]);
  // Fetched lazily — a tenant-wide contact list is large and the filter row is
  // collapsed by default, so nothing is loaded until the row is opened or a
  // deep link arrives with a contact already applied.
  const needsContactOptions = showFilters || selectedContact !== null;
  useEffect(() => {
    if (!needsContactOptions) return;
    let cancelled = false;
    (async () => {
      try {
        // 'all' rather than 'active': a ticket can name a contact who has since
        // been deactivated, and that ticket still has to be findable.
        const contacts = scopedClientId
          ? await getContactsByClient(scopedClientId, 'all')
          : await getAllActiveContacts();
        if (!cancelled) setContactOptions(contacts);
      } catch {
        // A stale option list would offer contacts the client filter forbids.
        if (!cancelled) setContactOptions([]);
      }
    })();
    return () => { cancelled = true; };
  }, [needsContactOptions, scopedClientId]);
  // Outside the one-client scope the list is tenant-wide, so the row narrows it here. The applied
  // contact always stays listed so the control can show (and clear) it.
  const visibleContactOptions = useMemo(
    () => scopedClientId
      ? contactOptions
      : contactOptions.filter((c) => c.contact_name_id === selectedContact || clientRowAllows(clientRow, c.client_id)),
    [contactOptions, scopedClientId, clientRow, selectedContact],
  );

  const handleTableSortChange = useCallback((columnId: string, direction: 'asc' | 'desc') => {
    if (columnId === sortBy && direction === sortDirection) {
      return;
    }
    onSortChange(columnId, direction);
  }, [onSortChange, sortBy, sortDirection]);
  
  const tagEditGeneration = smartSearchGenerationRef.current;
  const tagEditBelongsToSmartSearch = smartSearch.active;
  const handleTagsChange = (ticketId: string, tags: ITag[]) => {
    // TagManager can finish an edit after its row has been replaced. Keep that
    // callback bound to the list/search generation that rendered it.
    if (tagEditGeneration !== smartSearchGenerationRef.current) {
      return;
    }
    // A tag edit is a user-authored update and remains visible when search ends.
    ticketTagsRef.current[ticketId] = tags;
    if (tagEditBelongsToSmartSearch) {
      const nextMetadata: TicketSmartSearchRowMetadata = {
        ...smartSearchMetadataRef.current,
        ticketTags: { ...smartSearchMetadataRef.current.ticketTags, [ticketId]: tags },
      };
      smartSearchMetadataRef.current = nextMetadata;
      setSmartSearchMetadata(nextMetadata);
    }

    // Update unique tags list if needed
    setAllUniqueTags(current => {
      const currentTagTexts = new Set(current.map(t => t.tag_text));
      const newTags = tags.filter(tag => !currentTagTexts.has(tag.tag_text));
      // Only return a new array if there are actually new tags to add
      if (newTags.length === 0) {
        return current;
      }
      return [...current, ...newTags];
    });
  };

  useEffect(() => {
    setTickets(initialTickets);
    // New list payload means pagination/filters changed; reset any inline expansion state.
    setExpandedBundleMasters(new Set());
    setLoadedBundleChildrenMasters(new Set());
  }, [initialTickets]);

  // Avatar URLs are now provided via initialAgentAvatarUrls from server-side consolidated fetch
  useEffect(() => {
    setAdditionalAgentAvatarUrls(initialAgentAvatarUrls);
  }, [initialAgentAvatarUrls]);

  // Team avatar URLs are now provided via initialTeamAvatarUrls from server-side consolidated fetch
  useEffect(() => {
    setTeamAvatarUrls(initialTeamAvatarUrls);
  }, [initialTeamAvatarUrls]);

  // Sync search query from external changes (back/forward navigation).
  // Only fires when the container's value differs from what we last emitted.
  const lastEmittedSearchRef = useRef(filterValues.searchQuery ?? '');
  useEffect(() => {
    const incoming = filterValues.searchQuery ?? '';
    if (incoming !== lastEmittedSearchRef.current) {
      lastEmittedSearchRef.current = incoming;
      setSearchQuery(incoming);
    }
  }, [filterValues.searchQuery]);

  // Ticket tags are now provided via initialTicketTags from server-side consolidated fetch
  useEffect(() => {
    ticketTagsRef.current = initialTicketTags;
    setTagsVersion(v => v + 1);
  }, [initialTicketTags]);

  // No longer need client-side tag fetching since we get all tags from server

  const debouncedSearchQuery = useDebouncedValue(searchQuery, 500);

  // Emit debounced search query changes to the container
  const isFirstSearchEmit = useRef(true);
  useEffect(() => {
    if (isFirstSearchEmit.current) {
      isFirstSearchEmit.current = false;
      return;
    }
    if (smartSearch.active) {
      // In smart mode the typed text is the Jev query, not a keyword filter.
      return;
    }
    lastEmittedSearchRef.current = debouncedSearchQuery;
    onFilterChange({ searchQuery: debouncedSearchQuery });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debouncedSearchQuery]);

  // Persist bundle view preference to localStorage
  useEffect(() => {
    if (typeof window === 'undefined') return;
    window.localStorage.setItem(BUNDLE_VIEW_STORAGE_KEY, bundleView);
  }, [bundleView]);

  // Density is board -> tenant -> 50, and localStorage is deliberately neither
  // read nor written any more. Left in place, a value any user had ever nudged
  // would silently outrank every board's configured density forever, for that
  // user, on every board — a per-browser setting quietly beating tenant-wide
  // configuration is not a precedence anyone can reason about.
  const ticketListDensityLevel = viewPresentation?.densityLevel ?? TICKET_LIST_DENSITY_DEFAULT;

  const handleTicketListDensityChange = useCallback((value: number) => {
    onViewPresentationChange?.({ densityLevel: normalizeTicketListDensityLevel(value) });
  }, [onViewPresentationChange]);

  const densityClasses = useMemo(() => {
    const index = Math.min(
      TICKET_LIST_DENSITY_PRESETS.length - 1,
      Math.max(0, Math.round(ticketListDensityLevel / TICKET_LIST_DENSITY_STEP))
    );
    return { ...LIST_FILTER_DENSITY_PRESETS[index], ...TICKET_LIST_DENSITY_PRESETS[index] };
  }, [ticketListDensityLevel]);


  const statusOptions = useMemo(
    () => buildTicketStatusFilterOptions(rawStatusOptions, selectedBoard, selectedStatus),
    [rawStatusOptions, selectedBoard, selectedStatus]
  );

  // Board tab strip: open-ticket counts are decoration, so they load out of band
  // and the tabs render without pills until (or unless) the stats arrive.
  const [boardStats, setBoardStats] = useState<Record<string, BoardListStats> | null>(initialBoardStats ?? null);
  useEffect(() => {
    if (initialBoardStats) return;
    let cancelled = false;
    void (async () => {
      try {
        const stats = await getBoardListStats();
        if (!cancelled) {
          setBoardStats(stats);
        }
      } catch (error) {
        // Counts are not worth a toast; the strip stays usable without them.
        console.error('Failed to load board ticket counts:', error);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [initialBoardStats]);

  // Board identity (manager, SLA policy) for the header. Loaded out of band
  // alongside the stats, for the same reason: the header's identity is the part
  // that must be instant, and its ownership line is decoration that can arrive a
  // beat later without the header ever looking broken.
  const [boardIdentities, setBoardIdentities] = useState<Record<string, BoardIdentity> | null>(
    () => (initialBoardIdentities
      ? Object.fromEntries(initialBoardIdentities.map(row => [row.boardId, row]))
      : null)
  );
  useEffect(() => {
    if (initialBoardIdentities) return;
    let cancelled = false;
    void (async () => {
      try {
        const rows = await getBoardIdentities();
        if (!cancelled) {
          setBoardIdentities(Object.fromEntries(rows.map(row => [row.boardId, row])));
        }
      } catch (error) {
        console.error('Failed to load board identities:', error);
      }
    })();
    return () => { cancelled = true; };
  }, [initialBoardIdentities]);

  // Presentation-only gate on the save/reset items; the actions enforce it too.
  const [canManageViewDefaults, setCanManageViewDefaults] = useState(initialCanManageViewDefaults === true);
  useEffect(() => {
    if (initialCanManageViewDefaults !== undefined) return;
    let cancelled = false;
    void (async () => {
      try {
        const allowed = await canManageTicketViewDefaults();
        if (!cancelled) setCanManageViewDefaults(allowed === true);
      } catch {
        // Denied-by-default: a failed permission read must not reveal the control.
      }
    })();
    return () => { cancelled = true; };
  }, [initialCanManageViewDefaults]);

  const [isSavingView, setIsSavingView] = useState(false);

  const activeBoard = useMemo(
    () => (selectedBoard ? boards.find(board => board.board_id === selectedBoard) ?? null : null),
    [boards, selectedBoard]
  );

  // The live view, projected into the same shape as what is stored, so the
  // "differs from saved" comparison is between like and like. Board scope and
  // search are excluded by capture, so they can never make a view look dirty.
  const liveViewSettings = useMemo<TicketViewSettings>(() => captureTicketViewSettings({
    filters: { ...filterValues, sortBy, sortDirection },
    columnVisibility: viewPresentation?.columnVisibility,
    columnOrder: viewPresentation?.columnOrder,
    tagsInlineUnderTitle: viewPresentation?.tagsInlineUnderTitle,
    densityLevel: viewPresentation?.densityLevel,
  }), [filterValues, sortBy, sortDirection, viewPresentation]);

  const viewIsDirty = useMemo(
    () => ticketViewDiffersFromSaved(liveViewSettings, savedViewSettings),
    [liveViewSettings, savedViewSettings]
  );

  // Where a save goes depends on which tab is active: a board tab writes that
  // board's document, the All-tickets tab writes the tenant layer that already
  // backs the Display Settings screen. Same affordance, correct altitude, no new
  // mechanism on either side.
  const handleSaveDefaultView = useCallback(async () => {
    setIsSavingView(true);
    try {
      if (selectedBoard) {
        const result = await saveBoardDefaultView(selectedBoard, liveViewSettings);
        if (isActionMessageError(result) || isActionPermissionError(result)) {
          handleError(getErrorMessage(result), t('dashboard.viewMenu.saveFailed', 'Failed to save the default view'));
          return;
        }
        onSavedViewChanged?.(selectedBoard, liveViewSettings);
      } else {
        const result = await updateTicketingDisplaySettings({ list: liveViewSettings });
        if (isActionPermissionError(result)) {
          handleError(getErrorMessage(result), t('dashboard.viewMenu.saveFailed', 'Failed to save the default view'));
          return;
        }
        onSavedViewChanged?.(null, liveViewSettings);
      }
      toast.success(t('dashboard.viewMenu.saved', 'Default view saved'));
    } catch (error) {
      handleError(error, t('dashboard.viewMenu.saveFailed', 'Failed to save the default view'));
    } finally {
      setIsSavingView(false);
    }
  }, [selectedBoard, liveViewSettings, onSavedViewChanged, t]);

  const handleResetDefaultView = useCallback(async () => {
    if (!selectedBoard) {
      // The All-tickets tab is the tenant layer itself; "reset to tenant
      // default" there would mean resetting to the catalog, which is a
      // different, larger action than this menu item promises.
      return;
    }
    setIsSavingView(true);
    try {
      const result = await clearBoardDefaultView(selectedBoard);
      if (isActionMessageError(result) || isActionPermissionError(result)) {
        handleError(getErrorMessage(result), t('dashboard.viewMenu.resetFailed', 'Failed to reset the view'));
        return;
      }
      onSavedViewChanged?.(selectedBoard, null);
      toast.success(t('dashboard.viewMenu.reset', 'Reset to tenant default'));
    } catch (error) {
      handleError(error, t('dashboard.viewMenu.resetFailed', 'Failed to reset the view'));
    } finally {
      setIsSavingView(false);
    }
  }, [selectedBoard, onSavedViewChanged, t]);

  const boardTabs = useMemo(
    () => buildBoardTabs({
      boards,
      activeBoardId: selectedBoard,
      stats: boardStats,
      allTabLabel: t('dashboard.boardTabs.all', 'All tickets'),
      unnamedBoardLabel: t('bulk.move.unnamedBoard', 'Unnamed board'),
    }),
    [boards, selectedBoard, boardStats, t]
  );
  const activeBoardTabId = boardTabId(selectedBoard);

  // Named views the server offers this caller (a seat technician's Client IT / With MSP / Unassigned / All).
  // They are a second face on the list's own `listView` filter: one tab is "this key is set", and the
  // count on it is the number of rows that filter returns, computed by the server in the same pass.
  const listViewTabs = useMemo(
    () => (namedViews ?? []).map((view): BoardTabDescriptor => ({
      id: view.key,
      boardId: null,
      label: t(view.labelKey, view.defaultLabel),
      openTicketCount: view.count,
      isInactive: false,
    })),
    [namedViews, t]
  );
  const activeListViewKey = namedViews?.find((view) => view.key === filterValues.listView)?.key
    ?? namedViews?.find((view) => view.key === 'all')?.key
    ?? namedViews?.[0]?.key
    ?? '';
  const handleListViewSelect = useCallback((key: string) => {
    if (key === activeListViewKey) return;
    onFilterChange({ listView: key }, { pushHistory: true });
  }, [activeListViewKey, onFilterChange]);

  // Helper function to generate URL with current filter state
  const getCurrentFiltersQuery = useCallback(() => {
    const params = new URLSearchParams();
    const f = filterValues;
    writeTicketPopulationParams(params, f);

    // Only add non-default/non-empty values to URL
    if (f.boardIds && f.boardIds.length > 0) {
      params.set('boardIds', f.boardIds.join(','));
    } else if (f.boardId) {
      params.set('boardId', f.boardId);
    }
    if (f.excludeBoardIds && f.excludeBoardIds.length > 0) {
      params.set('excludeBoardIds', f.excludeBoardIds.join(','));
    }
    if (f.contactId) params.set('contactId', f.contactId);
    if (f.statusId && f.statusId !== TICKET_STATUS_FILTER_OPEN) params.set('statusId', f.statusId);
    if (f.priorityId && f.priorityId !== 'all') params.set('priorityId', f.priorityId);
    if (f.categoryIds && f.categoryIds.length > 0) {
      params.set('categoryIds', f.categoryIds.join(','));
    } else if (f.categoryId) {
      params.set('categoryId', f.categoryId);
    }
    if (f.excludeCategoryIds && f.excludeCategoryIds.length > 0) {
      params.set('excludeCategoryIds', f.excludeCategoryIds.join(','));
    }
    if (f.searchQuery) params.set('searchQuery', f.searchQuery);
    if (f.boardFilterState && f.boardFilterState !== 'active') {
      params.set('boardFilterState', f.boardFilterState);
    }
    if (f.assignedToIds && f.assignedToIds.length > 0) {
      params.set('assignedToIds', f.assignedToIds.join(','));
    }
    if (f.assignedTeamIds && f.assignedTeamIds.length > 0) {
      params.set('assignedTeamIds', f.assignedTeamIds.join(','));
    }
    if (f.includeUnassigned) {
      params.set('includeUnassigned', 'true');
    }
    if (f.dueDateFilter && f.dueDateFilter !== 'all') {
      params.set('dueDateFilter', f.dueDateFilter);
      if (f.dueDateFrom) params.set('dueDateFrom', f.dueDateFrom);
      if (f.dueDateTo) params.set('dueDateTo', f.dueDateTo);
    }
    if (f.bundleView && f.bundleView !== 'bundled') {
      params.set('bundleView', f.bundleView);
    }
    if (f.listView) params.set('listView', f.listView);
    if (f.responseState && f.responseState !== 'all') {
      params.set('responseState', f.responseState);
    }
    if (allowSlaStatusFilter && f.slaStatusFilter && f.slaStatusFilter !== 'all') {
      params.set('slaStatusFilter', f.slaStatusFilter);
    }
    if (f.tags && f.tags.length > 0) {
      params.set('tags', f.tags.join(','));
    }
    const whereParam = encodeTicketWhere(f.where);
    if (whereParam) params.set('where', whereParam);
    if (sortBy && sortBy !== 'entered_at') {
      params.set('sortBy', sortBy);
    }
    if (sortDirection && sortDirection !== 'desc') {
      params.set('sortDirection', sortDirection);
    }
    if (currentPage > 1) params.set('page', String(currentPage));
    if (pageSize !== 10) params.set('pageSize', String(pageSize));

    return params.toString();
  }, [allowSlaStatusFilter, filterValues, sortBy, sortDirection, currentPage, pageSize]);

  const onQuickViewClient = useCallback(async (clientId: string) => {
    if (!clientId) return;

    openDrawer(
      <div className="p-4 text-sm text-gray-600">
        {t('dashboard.drawer.loading', 'Loading...')}
      </div>,
      undefined,
      undefined,
      '900px'
    );
    try {
      const client = await getClientById(clientId);
      if (!client) {
        replaceDrawer(
          <div className="p-4 text-sm text-gray-600">
            {t('dashboard.drawer.clientNotFound', 'Client not found.')}
          </div>
        );
        return;
      }

      replaceDrawer(
        renderClientDetails
          ? renderClientDetails({ id: `${id}-client-details`, client })
          : (
            <div className="p-4 text-sm text-gray-600">
              {t('dashboard.drawer.clientRendererMissing', 'Client details are unavailable in this context.')}
            </div>
          ),
        undefined,
        '900px'
      );
    } catch (e) {
      const message = e instanceof Error
        ? e.message
        : t('dashboard.drawer.clientLoadFailed', 'Failed to load client.');
      replaceDrawer(<div className="p-4 text-sm text-red-600">{message}</div>);
    }
  }, [id, openDrawer, replaceDrawer, renderClientDetails, t]);

  const onQuickViewContact = useCallback(async (contactNameId: string) => {
    if (!contactNameId) return;

    openDrawer(
      <div className="p-4 text-sm text-gray-600">
        {t('dashboard.drawer.loading', 'Loading...')}
      </div>,
      undefined,
      undefined,
      '900px'
    );
    try {
      const contact = await getContactByContactNameId(contactNameId);
      if (!contact) {
        replaceDrawer(
          <div className="p-4 text-sm text-gray-600">
            {t('info.contactNotFound', 'Contact not found.')}
          </div>
        );
        return;
      }

      // ContactDetailsView resolves the contact's client name and phone country
      // from this list, so the owning client is all it needs.
      const client = contact.client_id ? await getClientById(contact.client_id) : null;

      replaceDrawer(
        renderContactDetails
          ? renderContactDetails({
            id: `${id}-contact-details`,
            contact,
            clients: client ? [client] : [],
            userId: currentUser?.user_id,
          })
          : (
            <div className="p-4 text-sm text-gray-600">
              {t('dashboard.drawer.contactRendererMissing', 'Contact details are unavailable in this context.')}
            </div>
          ),
        undefined,
        '900px'
      );
    } catch (e) {
      const message = e instanceof Error
        ? e.message
        : t('info.contactLoadFailed', 'Failed to load contact.');
      replaceDrawer(<div className="p-4 text-sm text-red-600">{message}</div>);
    }
  }, [currentUser?.user_id, id, openDrawer, replaceDrawer, renderContactDetails, t]);

  // Custom function for clicking on tickets with filter preservation
  const handleTicketClick = useCallback((ticketId: string) => {
    const filterQuery = getCurrentFiltersQuery();
    const href = filterQuery
      ? `/msp/tickets/${ticketId}?returnFilters=${encodeURIComponent(filterQuery)}`
      : `/msp/tickets/${ticketId}`;
    navigateAwayTo(href);
  }, [getCurrentFiltersQuery, navigateAwayTo]);


  const [expandedBundleMasters, setExpandedBundleMasters] = useState<Set<string>>(new Set());
  const [loadedBundleChildrenMasters, setLoadedBundleChildrenMasters] = useState<Set<string>>(new Set());

  const isBundleExpanded = useCallback(
    (masterTicketId: string) => expandedBundleMasters.has(masterTicketId),
    [expandedBundleMasters]
  );

  const toggleBundleExpanded = useCallback(async (masterTicketId: string) => {
    const willExpand = !expandedBundleMasters.has(masterTicketId);

    // Toggle immediately for responsive UI.
    setExpandedBundleMasters(prev => {
      const next = new Set(prev);
      if (next.has(masterTicketId)) next.delete(masterTicketId);
      else next.add(masterTicketId);
      return next;
    });

    // In bundled view, the list API intentionally omits children. Load them on first expand.
    if (
      willExpand &&
      bundleView === 'bundled' &&
      !loadedBundleChildrenMasters.has(masterTicketId)
    ) {
      try {
        const children = await fetchBundleChildrenForMaster(masterTicketId);
        if (isActionMessageError(children) || isActionPermissionError(children)) {
          handleError(getErrorMessage(children), t('errors.loadBundledTickets', 'Failed to load bundled tickets'));
          return;
        }
        ticketTagsRef.current = { ...ticketTagsRef.current, ...children.metadata.ticketTags };
        setTagsVersion((v) => v + 1);
        setAdditionalAgentAvatarUrls((prev) => ({ ...prev, ...children.metadata.agentAvatarUrls }));
        setTeamAvatarUrls((prev) => ({ ...prev, ...children.metadata.teamAvatarUrls }));
        if (children.tickets.length > 0) {
          setTickets(prev => {
            const existing = new Set(prev.map(t => t.ticket_id).filter((id): id is string => !!id));
            const next = [...prev];
            for (const child of children.tickets) {
              if (child.ticket_id && !existing.has(child.ticket_id)) {
                next.push(child);
                existing.add(child.ticket_id);
              }
            }
            return next;
          });
        }
        setLoadedBundleChildrenMasters(prev => {
          const next = new Set(prev);
          next.add(masterTicketId);
          return next;
        });
      } catch (error) {
        handleError(error, t('errors.loadBundledTickets', 'Failed to load bundled tickets'));
      }
    }
  }, [bundleView, currentUser, expandedBundleMasters, loadedBundleChildrenMasters, t]);

  const displayedTickets = useMemo(() => {
    // In bundled view we collapse children under masters and allow expanding inline.
    // In individual view we show tickets as returned (flat list).
    if (bundleView === 'individual') {
      return tickets;
    }

    const childrenByMaster = new Map<string, ITicketListItem[]>();
    const mastersOrStandalone: ITicketListItem[] = [];
    const orphans: ITicketListItem[] = [];

    const presentIds = new Set(tickets.map(t => t.ticket_id).filter((id): id is string => !!id));

    for (const t of tickets) {
      if (!t.ticket_id) continue;
      if (t.master_ticket_id) {
        // Child ticket
        if (presentIds.has(t.master_ticket_id)) {
          const list = childrenByMaster.get(t.master_ticket_id) || [];
          list.push(t);
          childrenByMaster.set(t.master_ticket_id, list);
        } else {
          orphans.push(t);
        }
      } else {
        mastersOrStandalone.push(t);
      }
    }

    // Stable ordering of children per master
    for (const [mid, list] of childrenByMaster.entries()) {
      list.sort((a, b) => {
        const au = a.updated_at ? new Date(a.updated_at).getTime() : 0;
        const bu = b.updated_at ? new Date(b.updated_at).getTime() : 0;
        return bu - au;
      });
      childrenByMaster.set(mid, list);
    }

    const result: ITicketListItem[] = [];
    for (const t of mastersOrStandalone) {
      result.push(t);
      if ((t.bundle_child_count ?? 0) > 0 && t.ticket_id) {
        if (expandedBundleMasters.has(t.ticket_id)) {
          const kids = childrenByMaster.get(t.ticket_id) || [];
          result.push(...kids);
        }
      }
    }

    // Append children whose masters aren't on this page
    if (orphans.length > 0) {
      orphans.sort((a, b) => {
        const au = a.updated_at ? new Date(a.updated_at).getTime() : 0;
        const bu = b.updated_at ? new Date(b.updated_at).getTime() : 0;
        return bu - au;
      });
      result.push(...orphans);
    }

    return result;
  }, [tickets, bundleView, expandedBundleMasters]);

  // Add id to each ticket for DataTable keys (no client-side filtering needed)
  const ticketsWithIds = useMemo(() =>
    displayedTickets.map((ticket): any => ({
      ...ticket,
      id: ticket.ticket_id
    })), [displayedTickets]);

  const selectableTicketIds = useMemo(
    () => {
      const ids = ticketsWithIds
        .map(ticket => ticket.ticket_id)
        .filter((id): id is string => typeof id === 'string' && id.length > 0);
      return Array.from(new Set(ids));
    },
    [ticketsWithIds]
  );

  // Drop selections the ordinary list no longer holds after a page refresh.
  // While smart mode is active the candidate set comes from the panel, not this
  // page, so a streamed off-page selection must survive; exiting smart mode
  // clears the selection explicitly.
  useEffect(() => {
    setSelectedTicketIds(prev => pruneSelectedTicketIds(prev, new Set(selectableTicketIds), smartSearch.active));
  }, [selectableTicketIds, smartSearch.active]);

  const rangeSelect = useRangeSelection<string>({
    items: visibleTicketIds,
    getId: (id) => id,
    selectedIds: selectedTicketIds,
    onSelectedIdsChange: (next) => {
      let shrank = false;
      for (const id of selectedTicketIds) {
        if (!next.has(id)) { shrank = true; break; }
      }
      if (shrank) setAllMatchingMode(false);
      setSelectedTicketIds(next);
    },
  });

  const handleSelectAllVisibleTickets = useCallback((shouldSelect: boolean) => {
    if (!shouldSelect) {
      setAllMatchingMode(false);
    }
    const visibleIds = visibleTicketIds.filter((id): id is string => !!id);

    setSelectedTicketIds(prev => {
      if (visibleIds.length === 0) {
        return prev;
      }

      const next = new Set(prev);

      if (shouldSelect) {
        let changed = false;
        visibleIds.forEach(id => {
          if (!next.has(id)) {
            next.add(id);
            changed = true;
          }
        });
        return changed ? next : prev;
      }

      let changed = false;
      visibleIds.forEach(id => {
        if (next.delete(id)) {
          changed = true;
        }
      });
      return changed ? next : prev;
    });
  }, [visibleTicketIds]);

  const clearSelection = useCallback(() => {
    setSelectedTicketIds(prev => (prev.size === 0 ? prev : new Set<string>()));
    setAllMatchingMode(false);
    setOffPageBoardById(prev => (Object.keys(prev).length === 0 ? prev : {}));
  }, []);

  const exportFilters = useMemo((): ITicketListFilters => ({
    reportScope: filterValues.reportScope,
    reportWhere: filterValues.reportWhere,
    quickStat: filterValues.quickStat,
    listView: filterValues.listView,
    boardIds: selectedBoards.length > 0 ? selectedBoards : undefined,
    excludeBoardIds: excludedBoards.length > 0 ? excludedBoards : undefined,
    statusId: selectedStatus,
    priorityId: selectedPriority,
    categoryIds: selectedCategories.length > 0 ? selectedCategories : undefined,
    excludeCategoryIds: excludedCategories.length > 0 ? excludedCategories : undefined,
    contactId: selectedContact ?? undefined,
    searchQuery: debouncedSearchQuery,
    boardFilterState: boardFilterState,
    showOpenOnly: isTicketStatusOpenFilter(selectedStatus),
    tags: selectedTags.length > 0 ? selectedTags : undefined,
    assignedToIds: selectedAssignees.length > 0 ? selectedAssignees : undefined,
    assignedTeamIds: selectedTeams.length > 0 ? selectedTeams : undefined,
    includeUnassigned: includeUnassigned || undefined,
    dueDateFilter: selectedDueDateFilter !== 'all' ? selectedDueDateFilter as ITicketListFilters['dueDateFilter'] : undefined,
    dueDateFrom: filterValues.dueDateFrom,
    dueDateTo: filterValues.dueDateTo,
    responseState: selectedResponseState !== 'all' ? selectedResponseState : undefined,
    slaStatusFilter: allowSlaStatusFilter && selectedSlaStatus !== 'all' ? selectedSlaStatus as ITicketListFilters['slaStatusFilter'] : undefined,
    sortBy,
    sortDirection,
    bundleView,
    where: selectedWhere,
  }), [
    selectedBoards, excludedBoards, selectedStatus, selectedPriority, selectedCategories, excludedCategories,
    selectedContact, debouncedSearchQuery, boardFilterState, selectedTags,
    selectedAssignees, selectedTeams, includeUnassigned, selectedDueDateFilter,
    filterValues.reportScope, filterValues.reportWhere, filterValues.quickStat, filterValues.listView,
    filterValues.dueDateFrom, filterValues.dueDateTo, selectedResponseState,
    allowSlaStatusFilter, selectedSlaStatus, sortBy, sortDirection, bundleView, selectedWhere,
  ]);

  // Smart search runs over the chips alone; the typed text is the Jev query.
  const smartSearchFilters = useMemo((): ITicketListFilters => ({ ...exportFilters, searchQuery: '' }), [exportFilters]);
  const smartSearchFiltersKey = useMemo(() => JSON.stringify(smartSearchFilters), [smartSearchFilters]);
  const smartSearchFiltersStale = smartSearch.active && smartSearch.filtersKey !== smartSearchFiltersKey;

  const smartSearchRunKey = String(smartSearch.runToken);
  const activeSmartSearchRunKey = smartSearch.active ? smartSearchRunKey : null;

  // Begin a fresh run: bump the generation so any in-flight report from the
  // previous run is discarded, and replace the cache so its rows cannot leak
  // into the new candidate set.
  const beginSmartSearchRun = useCallback((runToken: number) => {
    const generation = smartSearchGenerationRef.current + 1;
    smartSearchGenerationRef.current = generation;
    const emptyMetadata: TicketSmartSearchRowMetadata = {
      agentAvatarUrls: {},
      teamAvatarUrls: {},
      ticketTags: {},
    };
    smartSearchMetadataRef.current = emptyMetadata;
    setSmartSearchMetadata(emptyMetadata);
    setSmartSearchRunCache(createSmartSearchRunCache<ITicketListItem>(String(runToken), generation));
  }, []);

  const runSmartSearch = useCallback((rawQuery: string) => {
    const query = rawQuery.trim();
    if (!smartSearchAvailable || query.length === 0) {
      return;
    }
    beginSmartSearchRun(smartSearch.runToken + 1);
    clearSelection();
    // Leave keyword mode: the container must not keep filtering by the typed text.
    if ((filterValues.searchQuery ?? '') !== '') {
      lastEmittedSearchRef.current = '';
      onFilterChange({ searchQuery: '' });
    }
    setSmartSearch(() => ({
      active: true,
      query,
      runToken: smartSearch.runToken + 1,
      filtersKey: smartSearchFiltersKey,
      scope: smartSearchFilters,
    }));
  }, [smartSearchAvailable, smartSearch.runToken, beginSmartSearchRun, clearSelection, filterValues.searchQuery, onFilterChange, smartSearchFilters, smartSearchFiltersKey]);

  const rerunSmartSearch = useCallback(() => {
    // A rerun captures the latest chips and scores that different candidate set,
    // so the previous selections and streamed rows are no longer actionable;
    // clear them with the old rows.
    beginSmartSearchRun(smartSearch.runToken + 1);
    clearSelection();
    setSmartSearch((prev) => ({
      ...prev,
      runToken: prev.runToken + 1,
      filtersKey: smartSearchFiltersKey,
      scope: smartSearchFilters,
    }));
  }, [smartSearch.runToken, beginSmartSearchRun, clearSelection, smartSearchFilters, smartSearchFiltersKey]);

  const exitSmartSearch = useCallback(() => {
    smartSearchGenerationRef.current += 1;
    const emptyMetadata: TicketSmartSearchRowMetadata = {
      agentAvatarUrls: {},
      teamAvatarUrls: {},
      ticketTags: {},
    };
    smartSearchMetadataRef.current = emptyMetadata;
    setSmartSearchMetadata(emptyMetadata);
    setSmartSearchRunCache(createSmartSearchRunCache<ITicketListItem>('', smartSearchGenerationRef.current));
    clearSelection();
    setSmartSearch((prev) => (prev.active ? { ...prev, active: false } : prev));
  }, [clearSelection]);

  // Rows streamed by smart search carry their own authorized tags and avatar
  // urls. Merge batches only within this run; old panel callbacks are ignored
  // after a rerun or exit, even if their request resolves late.
  const smartSearchMetadataGeneration = smartSearchGenerationRef.current;
  const handleSmartSearchRowMetadata = useCallback((metadata: TicketSmartSearchRowMetadata) => {
    if (smartSearchMetadataGeneration !== smartSearchGenerationRef.current) {
      return;
    }
    const merged: TicketSmartSearchRowMetadata = {
      agentAvatarUrls: { ...smartSearchMetadataRef.current.agentAvatarUrls, ...metadata.agentAvatarUrls },
      teamAvatarUrls: { ...smartSearchMetadataRef.current.teamAvatarUrls, ...metadata.teamAvatarUrls },
      ticketTags: { ...smartSearchMetadataRef.current.ticketTags, ...metadata.ticketTags },
    };
    smartSearchMetadataRef.current = merged;
    setSmartSearchMetadata(merged);
    setTagsVersion((v) => v + 1);
  }, [smartSearchMetadataGeneration]);

  const smartSearchTicketTagsRef = useMemo(
    () => ({ current: smartSearchMetadata.ticketTags }),
    [smartSearchMetadata.ticketTags],
  );
  const displayedTicketTagsRef = smartSearch.active ? smartSearchTicketTagsRef : ticketTagsRef;
  const displayedAgentAvatarUrls = smartSearch.active ? smartSearchMetadata.agentAvatarUrls : additionalAgentAvatarUrls;
  const displayedTeamAvatarUrls = smartSearch.active ? smartSearchMetadata.teamAvatarUrls : teamAvatarUrls;

  // Every row the current run's panel holds, streamed or hydrated, so a
  // selection made from a bucket resolves against an authoritative row even
  // when the ordinary list has never loaded it. The run key and generation are
  // frozen into this callback: a report from a previous run is dropped instead
  // of merging into the current cache.
  const mergeSmartSearchRows = useMemo(() => {
    const runKey = smartSearchRunKey;
    // The cache carries the generation of the run it belongs to; freezing it
    // here means a callback from an earlier run reports the old generation and
    // is dropped by mergeSmartSearchRunRows.
    const generation = smartSearchRunCache.generation;
    return (rows: ITicketListItem[]) => {
      setSmartSearchRunCache((prev) => mergeSmartSearchRunRows(prev, { runKey, generation, rows }));
    };
  }, [smartSearchRunKey, smartSearchRunCache.generation]);
  const smartSearchRows = useMemo(
    () => smartSearchRunRows(smartSearchRunCache, activeSmartSearchRunKey),
    [smartSearchRunCache, activeSmartSearchRunKey]
  );
  const smartCandidateIds = useMemo(
    () => smartSearchRunCandidateIds(smartSearchRunCache, activeSmartSearchRunKey),
    [smartSearchRunCache, activeSmartSearchRunKey]
  );

  // The panel hydrates rows the stream could not score through the same by-id
  // loader the server uses, so they render with identical columns.
  const hydrateSmartSearchRows = useCallback(async (scope: ITicketListFilters, ids: string[]) => {
    const result = await loadTicketListItemsByIds(scope, ids);
    if (isActionMessageError(result) || isActionPermissionError(result)) {
      return result;
    }
    return { rows: result.tickets, metadata: result.metadata };
  }, []);
  const smartSearchRowId = useCallback((record: ITicketListItem) => record.ticket_id as string, []);

  // Clearing the box (or Escape) leaves smart mode and restores the keyword list.
  useEffect(() => {
    if (smartSearch.active && searchQuery === '') {
      exitSmartSearch();
    }
  }, [smartSearch.active, searchQuery, exitSmartSearch]);

  const handleSelectAllMatchingTickets = useCallback(async () => {
    // Smart mode's candidate set is the scope captured when the active run
    // started; the typed text is the Jev query, so enumerating the export
    // filters would keep the keyword narrowing and select far fewer tickets.
    // The current chips are deliberately not used here: they may have changed
    // while the run is still showing (the rerun prompt is up), and enumerating
    // them would enumerate a set the panel never scored.
    const scope = selectAllMatchingScope(smartSearch.active, smartSearch.scope ?? smartSearchFilters, exportFilters);
    const fallbackIds = selectAllMatchingFallbackIds(smartSearch.active, smartCandidateIds, selectableTicketIds);
    const generation = smartSearchGenerationRef.current;
    await selectMatchingTickets({
      loadIds: async () => {
        const allIds = await getAllMatchingTicketIds(scope);
        if (isActionMessageError(allIds) || isActionPermissionError(allIds)) {
          throw new Error(getErrorMessage(allIds));
        }
        return allIds;
      },
      // Both successful enumeration and fallback must belong to this run.
      isCurrent: () => generation === smartSearchGenerationRef.current,
      fallbackIds,
      onSelect: (ids) => {
        setSelectedTicketIds(new Set(ids));
        setAllMatchingMode(true);
      },
      onError: (error) => {
        console.error('Failed to fetch all matching ticket IDs:', error);
        toast.error(getErrorMessage(error));
      },
    });
  }, [
    smartSearch.active,
    smartSearch.scope,
    smartSearchFilters,
    exportFilters,
    smartCandidateIds,
    selectableTicketIds,
  ]);

  const handleBulkMoveBoardChange = useCallback(async (boardId: string) => {
    setSelectedDestinationBoardId(boardId);
    setDestinationStatusError('');
    setSelectedDestinationStatusId('');
    setDestinationBoardStatuses([]);

    if (!boardId) {
      return;
    }

    setIsLoadingDestinationStatuses(true);
    try {
      const statuses = await getBoardTicketStatuses(boardId);
      if (isActionMessageError(statuses) || isActionPermissionError(statuses)) {
        setDestinationStatusError(getErrorMessage(statuses));
        return;
      }
      const boardStatusOptions = statuses.map((status) => ({
        value: status.status_id as string,
        label: status.name,
      }));
      const defaultStatus = statuses.find((status) => status.is_default);

      setDestinationBoardStatuses(boardStatusOptions);

      if (defaultStatus) {
        setSelectedDestinationStatusId(defaultStatus.status_id);
      } else {
        setSelectedDestinationStatusId(boardStatusOptions[0]?.value || '');
      }

      if (boardStatusOptions.length === 0) {
        setDestinationStatusError(t('bulk.move.noStatusesConfigured', 'This board has no ticket statuses configured for selection.'));
      }
    } catch (error: unknown) {
      setDestinationStatusError(
        error instanceof Error ? error.message : t('bulk.move.loadStatusesFailed', 'Failed to load board statuses')
      );
    } finally {
      setIsLoadingDestinationStatuses(false);
    }
  }, [t]);


  const visibleTicketIdSet = useMemo(() => new Set(visibleTicketIds.filter((id): id is string => !!id)), [visibleTicketIds]);
  const allVisibleTicketsSelected = visibleTicketIds.length > 0 && visibleTicketIds.every(id => selectedTicketIds.has(id));
  const selectedTicketIdsArray = useMemo(() => Array.from(selectedTicketIds), [selectedTicketIds]);
  const hasHiddenSelections = useMemo(
    () => selectedTicketIdsArray.some(id => !visibleTicketIdSet.has(id)),
    [selectedTicketIdsArray, visibleTicketIdSet]
  );
  const isSelectionIndeterminate = selectedTicketIds.size > 0 && !allVisibleTicketsSelected;
  // Resolved against the ordinary list and the rows smart search streamed, so a
  // streamed off-page selection still reaches the bundle master picker, the
  // cross-client warning, and the bulk-error labels.
  const selectedTicketDetails = useMemo(
    () => buildSelectedTicketDetails(selectedTicketIds, [tickets, smartSearchRows]),
    [tickets, selectedTicketIds, smartSearchRows]
  );


  // The selected rows as the handoff dialog needs them: named by number or title, with the revision each must name.
  const selectedHandoffTickets = useMemo(
    (): BulkHandoffTicket[] => (seatHandoffDirection ? selectBulkHandoffTickets(selectedTicketIdsArray, tickets, smartSearchRows) : []),
    [seatHandoffDirection, selectedTicketIdsArray, tickets, smartSearchRows],
  );

  const handleBulkHandoffDone = useCallback((_handedOver: string[], failedTicketIds: string[]) => {
    // Refresh the list (rows, responsibility column and revisions); what is left selected is what still needs attention.
    if (failedTicketIds.length === 0) clearSelection();
    else setSelectedTicketIds(() => new Set(failedTicketIds));
    onFilterChange({});
  }, [clearSelection, onFilterChange]);

  // Board id for every ticket currently rendered on the page.
  const onPageBoardById = useMemo(() => {
    const map = new Map<string, string | null>();
    for (const ticket of tickets) {
      if (ticket.ticket_id) {
        map.set(ticket.ticket_id, ticket.board_id ?? null);
      }
    }
    return map;
  }, [tickets]);

  // Selected tickets whose board we don't yet know (not on this page, not yet fetched).
  const unresolvedBoardTicketIds = useMemo(
    () => selectedTicketIdsArray.filter(
      id => !onPageBoardById.has(id) && !(id in offPageBoardById)
    ),
    [selectedTicketIdsArray, onPageBoardById, offPageBoardById]
  );

  // While any selected board is still unknown the shared board can't be determined.
  const isResolvingSelectedBoards = unresolvedBoardTicketIds.length > 0;

  // Fetch boards for off-page selected rows so paginate-then-select and select-all-matching
  // can still determine a shared board. Both success and failure populate every requested id
  // (failures resolve to null) so the effect terminates and never refetches in a loop.
  useEffect(() => {
    if (unresolvedBoardTicketIds.length === 0) return;
    let cancelled = false;
    (async () => {
      let resolved: Array<{ ticket_id: string; board_id: string | null }> = [];
      try {
        const result = await getTicketBoardIds(unresolvedBoardTicketIds);
        if (isActionMessageError(result) || isActionPermissionError(result)) {
          console.warn('[TicketingDashboard] Failed to resolve selected ticket boards:', getErrorMessage(result));
        } else {
          resolved = result;
        }
      } catch (error) {
        console.error('[TicketingDashboard] Failed to resolve selected ticket boards:', error);
      }
      if (cancelled) return;
      setOffPageBoardById(prev => {
        const next = { ...prev };
        for (const row of resolved) {
          next[row.ticket_id] = row.board_id ?? null;
        }
        // Any id not returned (unauthorized or fetch failed) resolves to null so it is
        // treated as "no shared board" rather than being requested again indefinitely.
        for (const id of unresolvedBoardTicketIds) {
          if (!(id in next)) next[id] = null;
        }
        return next;
      });
    })();
    return () => {
      cancelled = true;
    };
  }, [unresolvedBoardTicketIds]);

  const selectedTicketsSharedBoardId = useMemo<string | null>(() => {
    if (selectedTicketIds.size === 0) return null;
    // Wait until every selected ticket's board is known.
    if (isResolvingSelectedBoards) return null;
    const uniqueBoardIds = new Set<string>();
    for (const id of selectedTicketIdsArray) {
      const boardId = onPageBoardById.has(id) ? onPageBoardById.get(id) : offPageBoardById[id];
      // A selected ticket with no board (or one we couldn't resolve) means there's no
      // single board to scope the status change to.
      if (typeof boardId !== 'string' || boardId.length === 0) return null;
      uniqueBoardIds.add(boardId);
    }
    return uniqueBoardIds.size === 1 ? Array.from(uniqueBoardIds)[0] : null;
  }, [selectedTicketIds.size, selectedTicketIdsArray, isResolvingSelectedBoards, onPageBoardById, offPageBoardById]);

  const hasSelection = selectedTicketIds.size > 0;
  const showSelectAllBanner = allVisibleTicketsSelected && !hasHiddenSelections && !allMatchingMode && totalCount > visibleTicketIds.length && visibleTicketIds.length > 0;

  const handleVisibleRowsChange = useCallback((rows: ITicketListItem[]) => {
    const ids = rows
      .map(row => row.ticket_id)
      .filter((id): id is string => typeof id === 'string' && id.length > 0);
    const uniqueIds = Array.from(new Set(ids));
    setVisibleTicketIds(prev => {
      if (prev.length === uniqueIds.length && prev.every((value, index) => value === uniqueIds[index])) {
        return prev;
      }
      return uniqueIds;
    });
  }, []);

  // Authoritative status_id → is_closed so the status pill colors by the status
  // definition (consistent per status) rather than the drift-prone per-ticket flag.
  const statusIsClosedById = useMemo(
    () => Object.fromEntries(rawStatusOptions.map((o) => [o.value, !!o.isClosed])),
    [rawStatusOptions]
  );

  const columns = useMemo(() => {
    const baseColumns = createTicketColumns({
      categories,
      categoryAliases,
      boards,
      // The live view outranks the tenant document here: the View menu is
      // interaction state layered over the resolved board->tenant->catalog
      // result, so what the user just toggled must win over what was stored.
      displaySettings: viewPresentation
        ? {
            ...(displaySettings || {}),
            list: {
              ...(displaySettings?.list || {}),
              columnVisibility: viewPresentation.columnVisibility,
              tagsInlineUnderTitle: viewPresentation.tagsInlineUnderTitle,
            },
          }
        : displaySettings || undefined,
      columnOrder: viewPresentation?.columnOrder,
      onTicketClick: handleTicketClick,
      isTicketChanged: (ticketId) => changeStateRef.current.has(ticketId),
      ticketTagsRef: displayedTicketTagsRef,
      onTagsChange: handleTagsChange,
      tagsReadOnly: !canUpdateTickets,
      tagSize: densityClasses.tagSize,
      showClient: true,
      onClientClick: onQuickViewClient,
      onContactClick: onQuickViewContact,
      statusIsClosedById,
      additionalAgentAvatarUrls: displayedAgentAvatarUrls,
      teamAvatarUrls: displayedTeamAvatarUrls,
      isBundleExpanded: bundleView === 'bundled' ? isBundleExpanded : undefined,
      onToggleBundleExpanded: bundleView === 'bundled' ? toggleBundleExpanded : undefined,
      t,
      locale,
      dateFormat,
    });

    const selectionColumn: ColumnDefinition<ITicketListItem> = {
      title: (
        <div
          className="flex items-center justify-center gap-0"
          onClick={(event) => event.stopPropagation()}
          onMouseDown={(event) => event.stopPropagation()}
        >
          <Checkbox
            id={`${id}-select-all`}
            checked={allVisibleTicketsSelected}
            indeterminate={isSelectionIndeterminate}
            onChange={(event: React.ChangeEvent<HTMLInputElement>) => {
              event.stopPropagation();
              if (!event.target.checked && allMatchingMode) {
                clearSelection();
              } else {
                handleSelectAllVisibleTickets(event.target.checked);
              }
            }}
            className="m-0"
            skipRegistration
          />
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                className="flex items-center p-0 ml-0.5 text-[rgb(var(--color-text-600))] hover:text-[rgb(var(--color-text-900))] focus:outline-none"
                onClick={(event) => event.stopPropagation()}
              >
                <ChevronDown className="h-3 w-3" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="min-w-[6rem]">
              <DropdownMenuItem onSelect={() => void handleSelectAllMatchingTickets()}>
                {t('actions.selectAll', 'Select all')}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={clearSelection}>
                {t('actions.deselectAll', 'Deselect all')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      ),
      dataIndex: 'selection',
      width: '4%',
      headerClassName: 'text-center px-4',
      cellClassName: 'relative text-center px-4',
      sortable: false,
      render: (_value: string, record: ITicketListItem) => {
        const ticketId = record.ticket_id;
        if (!ticketId) {
          return null;
        }

        const isChecked = rangeSelect.isSelected(ticketId);

        return (
          // Overlay fills the whole cell (incl. padding) so clicking anywhere in the
          // column toggles selection instead of navigating into the ticket.
          <div
            className="absolute inset-0 flex items-center justify-center cursor-pointer outline-none focus:outline-none focus-visible:outline-none focus-visible:ring-0"
            onClick={(event) => {
              event.stopPropagation();
              rangeSelect.handleSelect(ticketId, {
                shiftKey: event.shiftKey,
                selected: !isChecked,
                preventDefault: () => event.preventDefault(),
              });
              event.preventDefault();
            }}
            onMouseDown={(event) => event.stopPropagation()}
          >
            <Checkbox
              id={`${id}-select-${ticketId}`}
              checked={isChecked}
              onClick={(event: React.MouseEvent<HTMLInputElement>) => {
                event.stopPropagation();
                rangeSelect.handleSelect(ticketId, {
                  shiftKey: event.shiftKey,
                  selected: !isChecked,
                  preventDefault: () => event.preventDefault(),
                });
                event.preventDefault();
              }}
              onChange={() => { /* controlled via onClick for shift-range support */ }}
              className="m-0 pointer-events-none"
              skipRegistration
            />
          </div>
        );
      },
    };

    // Row actions live outside createTicketColumns: the menu needs navigation, which
    // that shared column factory (also used by non-dashboard lists) does not have.
    const actionsColumn = createTicketActionsColumn({
      t,
      onDuplicate: (ticketId) => navigateAwayTo(buildCreateTicketHref({
        duplicateFromTicketId: ticketId,
        isAlgaDeskMode: useAlgaDeskQuickAddForm,
      })),
      onBatchDuplicate: (ticketId) => setBatchDuplicateSourceId(ticketId),
      // Opens the template editor prefilled from the ticket. Nothing is saved until Save there.
      onCreateTemplate: (ticketId) => navigateAwayTo(`/msp/tickets/templates/new?fromTicket=${encodeURIComponent(ticketId)}`),
      canCreateTemplate: templatePermissions.create,
    });

    // Who is responsible for a ticket of a client in a seat arrangement. Present only when the server offers it
    // (the seat shape is released for the tenant); blank for every other ticket.
    const responsibilityColumn: ColumnDefinition<ITicketListItem> = {
      title: t('dashboard.responsibility.column', 'Responsible'),
      dataIndex: 'seat_responsibility',
      sortable: false,
      render: (value: unknown) => value === 'client_it' || value === 'msp'
        ? <Badge variant={value === 'client_it' ? 'info' : 'default-muted'}>{seatResponsibilityLabel(t, value)}</Badge>
        : null,
    };
    const listColumns = seatResponsibilityOffered ? [...baseColumns, responsibilityColumn] : baseColumns;

    // Duplicate and "Create template" are the only row actions and both write.
    return workspaceReadOnly ? [selectionColumn, ...listColumns] : [selectionColumn, ...listColumns, actionsColumn];
  }, [
    categories,
    categoryAliases,
    boards,
    displaySettings,
    viewPresentation,
    handleTicketClick,
    handleTagsChange,
    canUpdateTickets,
    displayedTicketTagsRef,
    displayedAgentAvatarUrls,
    displayedTeamAvatarUrls,
    workspaceReadOnly,
    onQuickViewClient,
    onQuickViewContact,
    id,
    allVisibleTicketsSelected,
    isSelectionIndeterminate,
    handleSelectAllVisibleTickets,
    rangeSelect,
    selectedTicketIds,
    clearSelection,
    handleSelectAllMatchingTickets,
    allMatchingMode,
    statusIsClosedById,
    additionalAgentAvatarUrls,
    teamAvatarUrls,
    isBundleExpanded,
    toggleBundleExpanded,
    bundleView,
    densityClasses.tagSize,
    navigateAwayTo,
    useAlgaDeskQuickAddForm,
    setBatchDuplicateSourceId,
    seatResponsibilityOffered,
    templatePermissions.create,
    t,
    locale,
    dateFormat,
  ]);

  const handleBulkDeleteClose = useCallback(() => {
    if (isBulkDeleting) {
      return;
    }
    setIsBulkDeleteDialogOpen(false);
    setBulkDeleteErrors([]);
  }, [isBulkDeleting]);

  const handleBulkMoveClose = useCallback(() => {
    if (isBulkMoving) {
      return;
    }
    setIsBulkMoveDialogOpen(false);
    setBulkMoveErrors([]);
    setSelectedDestinationBoardId('');
    setDestinationBoardStatuses([]);
    setSelectedDestinationStatusId('');
    setDestinationStatusError('');
    setIsLoadingDestinationStatuses(false);
    setBulkMoveNotificationSuppression(defaultNotificationSuppression());
  }, [isBulkMoving]);

  const handleConfirmBulkMove = useCallback(async () => {
    if (selectedTicketIdsArray.length === 0) {
      return;
    }

    if (!currentUser) {
      toast.error(t('bulk.auth.moveRequired', 'You must be logged in to move tickets'));
      return;
    }

    if (!selectedDestinationBoardId || !selectedDestinationStatusId || destinationBoardStatuses.length === 0) {
      return;
    }

    setIsBulkMoving(true);
    setBulkMoveErrors([]);

    try {
      const result = await moveTicketsToBoard(
        selectedTicketIdsArray,
        selectedDestinationBoardId,
        selectedDestinationStatusId,
        bulkMoveNotificationSuppression.suppressContactNotifications
          ? bulkMoveNotificationSuppression
          : undefined
      );

      if (result.movedIds.length > 0) {
        const movedSet = new Set(result.movedIds);
        setTickets(prev => prev.filter(ticket => {
          if (!ticket.ticket_id) {
            return true;
          }
          return !movedSet.has(ticket.ticket_id);
        }));
        onFilterChange({});
      }

      if (result.failed.length > 0) {
        setBulkMoveErrors(result.failed);
        setSelectedTicketIds(() => new Set(result.failed.map(item => item.ticketId)));
        toast.error(t('bulk.move.partialFailure', 'Some tickets could not be moved'));
        if (result.movedIds.length > 0) {
          toast.success(t('bulk.move.success', {
            count: result.movedIds.length,
            defaultValue: result.movedIds.length === 1 ? '{{count}} ticket moved' : '{{count}} tickets moved',
          }));
        }
      } else {
        if (result.movedIds.length > 0) {
          toast.success(t('bulk.move.success', {
            count: result.movedIds.length,
            defaultValue: result.movedIds.length === 1 ? '{{count}} ticket moved' : '{{count}} tickets moved',
          }));
        }
        clearSelection();
        setIsBulkMoveDialogOpen(false);
        setBulkMoveNotificationSuppression(defaultNotificationSuppression());
      }
    } catch (error) {
      handleError(error, t('bulk.move.failure', 'Failed to move selected tickets'));
    } finally {
      setIsBulkMoving(false);
    }
  }, [bulkMoveNotificationSuppression, clearSelection, currentUser, onFilterChange, selectedDestinationBoardId, selectedDestinationStatusId, selectedTicketIdsArray, destinationBoardStatuses.length, t]);

  const handleConfirmBulkDelete = useCallback(async () => {
    if (selectedTicketIdsArray.length === 0) {
      return;
    }

    if (!currentUser) {
      toast.error(t('bulk.auth.deleteRequired', 'You must be logged in to delete tickets'));
      return;
    }

    setIsBulkDeleting(true);
    setBulkDeleteErrors([]);

    try {
      const result = await deleteTickets(selectedTicketIdsArray);

      if (result.deletedIds.length > 0) {
        const deletedSet = new Set(result.deletedIds);
        setTickets(prev => prev.filter(ticket => {
          if (!ticket.ticket_id) {
            return true;
          }
          return !deletedSet.has(ticket.ticket_id);
        }));
      }

      if (result.failed.length > 0) {
        setBulkDeleteErrors(result.failed);
        setSelectedTicketIds(() => new Set(result.failed.map(item => item.ticketId)));

        if (result.deletedIds.length > 0) {
          toast.success(t('bulk.delete.success', {
            count: result.deletedIds.length,
            defaultValue: result.deletedIds.length === 1 ? '{{count}} ticket deleted' : '{{count}} tickets deleted',
          }));
        }
        toast.error(t('bulk.delete.partialFailure', 'Some tickets could not be deleted'));
      } else {
        if (result.deletedIds.length > 0) {
          toast.success(t('bulk.delete.success', {
            count: result.deletedIds.length,
            defaultValue: result.deletedIds.length === 1 ? '{{count}} ticket deleted' : '{{count}} tickets deleted',
          }));
        }
        clearSelection();
        setIsBulkDeleteDialogOpen(false);
      }
    } catch (error) {
      handleError(error, t('bulk.delete.failure', 'Failed to delete selected tickets'));
    } finally {
      setIsBulkDeleting(false);
    }
  }, [selectedTicketIdsArray, clearSelection, currentUser, t]);



  useEffect(() => {
    setTicketsRouteFilters(exportFilters);
    setTicketsRouteTotalCount(totalCount);
    setTicketsRouteSelectedTicketDetails(selectedTicketDetails);
    setTicketsRouteSelectedTicketsSharedBoardId(selectedTicketsSharedBoardId);
    setTicketsRouteIsResolvingSelectedBoards(isResolvingSelectedBoards);
    setTicketsRoutePriorityOptions(priorityOptions);
  }, [
    exportFilters,
    isResolvingSelectedBoards,
    priorityOptions,
    selectedTicketDetails,
    selectedTicketsSharedBoardId,
    setTicketsRouteFilters,
    setTicketsRouteIsResolvingSelectedBoards,
    setTicketsRoutePriorityOptions,
    setTicketsRouteSelectedTicketDetails,
    setTicketsRouteSelectedTicketsSharedBoardId,
    setTicketsRouteTotalCount,
    totalCount,
  ]);

  const printColumns = useMemo<PrintColumnOption<ITicketListItem>[]>(() => {
    // Export is a flat, every-field tabular view — its own concern, not the
    // interactive Refined List. It reads the shared column catalog and supplies
    // its own plain-text renderers below (keyed by dataIndex).

    const renderByDataIndex: Partial<Record<string, (ticket: ITicketListItem) => React.ReactNode>> = {
      ticket_number: (ticket) => ticket.ticket_number,
      title: (ticket) => ticket.title,
      status_name: (ticket) => ticket.status_name || t('dashboard.print.emptyValue', '—'),
      priority_name: (ticket) => ticket.priority_name || t('dashboard.print.emptyValue', '—'),
      board_name: (ticket) => ticket.board_name || t('dashboard.print.emptyValue', '—'),
      category_name: (ticket) => {
        if (ticket.subcategory_id) {
          const subcategory = categories.find((category) => category.category_id === ticket.subcategory_id);
          const parent = subcategory?.parent_category
            ? categories.find((category) => category.category_id === subcategory.parent_category)
            : null;
          if (subcategory && parent) return `${parent.category_name} → ${subcategory.category_name}`;
          if (subcategory) return subcategory.category_name;
        }
        return ticket.category_name || t('dashboard.print.emptyValue', '—');
      },
      client_name: (ticket) => ticket.client_name || t('dashboard.print.emptyValue', '—'),
      assigned_to_name: (ticket) => {
        const primary = ticket.assigned_to_name || ticket.assigned_team_name || t('dashboard.print.emptyValue', '—');
        const additionalAgents = ticket.additional_agents?.map((agent) => agent.name).filter(Boolean) ?? [];
        return additionalAgents.length > 0 ? `${primary}; +${additionalAgents.length}: ${additionalAgents.join(', ')}` : primary;
      },
      due_date: (ticket) => formatPrintDate(ticket.due_date, locale) || t('dashboard.print.noDueDate', 'No due date'),
      entered_at: (ticket) => formatPrintDateTime(ticket.entered_at, formatDate) || t('dashboard.print.emptyValue', '—'),
      entered_by_name: (ticket) => ticket.entered_by_name || t('dashboard.print.emptyValue', '—'),
      latest_activity_at: (ticket) => formatPrintDateTime(ticket.latest_activity_at, formatDate) || t('dashboard.print.emptyValue', '—'),
      tags: (ticket) => {
        const tags = ticket.ticket_id ? displayedTicketTagsRef.current[ticket.ticket_id] ?? [] : [];
        return tags.length > 0
          ? tags.map((tag) => tag.tag_text).join(', ')
          : t('dashboard.print.emptyValue', '—');
      },
    };

    return TICKET_COLUMNS.map((column) => {
      const dataIndexKey = column.dataIndex;
      const label = t(column.titleKey, column.titleFallback);
      const knownRenderer = renderByDataIndex[dataIndexKey];

      return {
        key: dataIndexKey,
        label,
        header: label,
        className: dataIndexKey === 'ticket_number'
          ? 'tickets-print-number-column'
          : dataIndexKey === 'title'
            ? 'tickets-print-title-column'
            : dataIndexKey === 'due_date' || dataIndexKey === 'entered_at' || dataIndexKey === 'latest_activity_at'
              ? 'tickets-print-date-column'
              : undefined,
        render: knownRenderer ?? ((ticket) => (
          formatTicketPrintValue(getTicketColumnValue(ticket, dataIndexKey), formatDate)
          || t('dashboard.print.emptyValue', '—')
        )),
      };
    });
  }, [
    categories,
    locale,
    t,
    displayedTicketTagsRef,
  ]);
  const {
    selectedColumnKeys: selectedTicketPrintColumnKeys,
    selectedColumns: selectedTicketPrintColumns,
    setSelectedColumnKeys: setSelectedTicketPrintColumnKeys,
    resetSelectedColumnKeys: resetSelectedTicketPrintColumnKeys,
  } = usePrintColumnSelection('print-columns:tickets-list', printColumns);

  const preparePrintTickets = useCallback(async () => {
    // An active run prints the candidate set captured at run start, not the
    // current chips, so a stale-filter prompt cannot change what is printed.
    const scope = smartSearch.active ? smartSearch.scope ?? smartSearchFilters : exportFilters;

    if (hasSelection && !allMatchingMode) {
      // Rows the ordinary list does not hold (streamed smart results, or an
      // off-page paginate-then-select) are hydrated through the same authorized
      // by-id loader the stream uses rather than silently dropped from the print.
      const { rows, missingIds } = collectSelectedTicketRows(selectedTicketIdsArray, [
        displayedTickets,
        smartSearchRows,
      ]);
      if (missingIds.length === 0) {
        setPrintTickets(rows);
        return;
      }
      const generation = smartSearchGenerationRef.current;
      const hydrated = await loadTicketListItemsByIds(scope, missingIds);
      // A rerun or exit while hydrating makes this result actionable for a run
      // that no longer exists; drop it rather than print stale rows.
      if (generation !== smartSearchGenerationRef.current) {
        return;
      }
      if (isActionMessageError(hydrated) || isActionPermissionError(hydrated)) {
        toast.error(getErrorMessage(hydrated));
        setPrintTickets(rows);
        return;
      }
      if (smartSearch.active) {
        mergeSmartSearchRows(hydrated.tickets);
        handleSmartSearchRowMetadata(hydrated.metadata);
      } else {
        ticketTagsRef.current = { ...ticketTagsRef.current, ...hydrated.metadata.ticketTags };
        setAdditionalAgentAvatarUrls((prev) => ({ ...prev, ...hydrated.metadata.agentAvatarUrls }));
        setTeamAvatarUrls((prev) => ({ ...prev, ...hydrated.metadata.teamAvatarUrls }));
        setTagsVersion((v) => v + 1);
      }
      const hydratedById = new Map(hydrated.tickets.map((ticket) => [ticket.ticket_id, ticket]));
      const complete = selectedTicketIdsArray
        .map((id) => hydratedById.get(id) ?? rows.find((row) => row.ticket_id === id))
        .filter((ticket): ticket is ITicketListItem => Boolean(ticket));
      setPrintTickets(complete);
      return;
    }

    const printPageSize = Math.max(
      totalCount,
      selectedTicketIds.size,
      pageSize,
      TICKET_PRINT_FALLBACK_PAGE_SIZE
    );
    const result = await fetchTicketsWithPagination(scope, 1, printPageSize);
    if (isActionMessageError(result) || isActionPermissionError(result)) {
      toast.error(getErrorMessage(result));
      setPrintTickets([]);
      return;
    }
    if (smartSearch.active) {
      handleSmartSearchRowMetadata(result.metadata);
    } else {
      ticketTagsRef.current = { ...ticketTagsRef.current, ...result.metadata.ticketTags };
    }
    const rows = hasSelection
      ? result.tickets.filter((ticket) => Boolean(ticket.ticket_id && selectedTicketIds.has(ticket.ticket_id)))
      : result.tickets;
    setPrintTickets(rows);
  }, [
    allMatchingMode,
    displayedTickets,
    exportFilters,
    hasSelection,
    mergeSmartSearchRows,
    handleSmartSearchRowMetadata,
    pageSize,
    selectedTicketIds,
    selectedTicketIdsArray,
    smartSearch.active,
    smartSearch.scope,
    smartSearchFilters,
    smartSearchRows,
    totalCount,
  ]);

  const cleanupPrintTickets = useCallback(() => {
    setPrintTickets(null);
  }, []);

  const { triggerPrint: triggerPrintTickets, isPreparing: isPreparingPrint } = usePrintAction({
    onBeforePrint: preparePrintTickets,
    onAfterPrint: cleanupPrintTickets,
  });


  const handleBoardSelect = useCallback((newSelectedBoards: string[], newExcludedBoards: string[]) => {
    const update = buildBoardSelectionFilterUpdate({
      selectedBoards: newSelectedBoards,
      excludedBoards: newExcludedBoards,
      statusOptions: rawStatusOptions,
      currentStatusId: selectedStatus,
    });

    // Narrowing the picker to exactly one board lands on that board's tab and
    // reveals its header, so it is an arrival by the same definition
    // resolveActiveBoardId uses and must apply that board's view. Without this,
    // the header would name one board while the columns, density and filters
    // still belonged to the previous one. Any other picker selection (none,
    // several, the no-board sentinel) is a multi-board filter, not an arrival —
    // it has no single board whose view could apply.
    const nextBoardId = resolveActiveBoardId(newSelectedBoards);
    const isArrival = nextBoardId !== null && nextBoardId !== selectedBoard;

    onFilterChange(update, isArrival ? { activeBoardTab: nextBoardId } : undefined);
  }, [onFilterChange, rawStatusOptions, selectedBoard, selectedStatus]);

  // A board tab is the same single-board filter the picker sets, so it goes
  // through the identical update path — the tab only adds "this was a
  // navigation" (history entry + last-active-board preference).
  const handleBoardTabSelect = useCallback((tabId: string) => {
    const nextBoardId = boardIdFromTabId(tabId);
    // Radix fires onValueChange for the already-active tab in some interactions
    // (and clicking "All tickets" while already there must not wipe a
    // multi-board selection). Bail before emitting so one click is one fetch.
    if (nextBoardId === selectedBoard) {
      return;
    }
    const { selectedBoards: nextSelected, excludedBoards: nextExcluded } = boardTabSelection(nextBoardId);
    onFilterChange(
      buildBoardSelectionFilterUpdate({
        selectedBoards: nextSelected,
        excludedBoards: nextExcluded,
        statusOptions: rawStatusOptions,
        currentStatusId: selectedStatus,
      }),
      { pushHistory: true, activeBoardTab: nextBoardId }
    );
  }, [onFilterChange, rawStatusOptions, selectedBoard, selectedStatus]);

  const handleCategorySelect = useCallback((newSelectedCategories: string[], newExcludedCategories: string[]) => {
    onFilterChange({
      categoryId: undefined, // clear legacy single-category field; arrays are the source of truth
      categoryIds: newSelectedCategories.length > 0 ? newSelectedCategories : undefined,
      excludeCategoryIds: newExcludedCategories.length > 0 ? newExcludedCategories : undefined,
    });
  }, [onFilterChange]);

  // Every `where` control and chip changes the row through here. Client and contact move together:
  // a contact the client row forbids is cleared in the *same* update, so one click is one debounced
  // fetch and no intermediate state applies both at once.
  const handleWhereChange = useCallback((nextWhere: PredicateGroup | undefined) => {
    const nextClientRow = getWhereTagSelection(nextWhere, 'client.id');
    const sameRow = JSON.stringify(nextClientRow) === JSON.stringify(clientRow);
    if (sameRow || !selectedContact) {
      onFilterChange({ where: nextWhere });
      return;
    }
    onFilterChange(contactFilterUpdateForClientChange({
      currentWhere: nextWhere,
      nextSelection: nextClientRow,
      currentContactId: selectedContact,
      contactClientId: contactOptions.find((c) => c.contact_name_id === selectedContact)?.client_id,
    }));
  }, [onFilterChange, clientRow, selectedContact, contactOptions]);

  const handleContactSelect = useCallback((contactId: string) => {
    onFilterChange({ contactId: contactId || undefined });
  }, [onFilterChange]);

  const handleClientFilterStateChange = useCallback((state: 'active' | 'inactive' | 'all') => {
    setClientFilterState(state);
  }, []);

  const handleClientTypeFilterChange = useCallback((type: 'all' | 'company' | 'individual') => {
    setClientTypeFilter(type);
  }, []);

  const handleResetFilters = useCallback(() => {
    setSearchQuery('');
    lastEmittedSearchRef.current = '';
    exitSmartSearch();
    setClientFilterState('active');
    setClientTypeFilter('all');

    onFilterChange({
      boardId: undefined,
      boardIds: undefined,
      excludeBoardIds: undefined,
      contactId: undefined,
      statusId: TICKET_STATUS_FILTER_OPEN,
      priorityId: 'all',
      categoryId: undefined,
      categoryIds: undefined,
      excludeCategoryIds: undefined,
      searchQuery: '',
      boardFilterState: 'active',
      showOpenOnly: true,
      tags: undefined,
      where: undefined,
      assignedToIds: undefined,
      assignedTeamIds: undefined,
      includeUnassigned: false,
      dueDateFilter: undefined,
      dueDateFrom: undefined,
      dueDateTo: undefined,
      responseState: undefined,
      slaStatusFilter: undefined,
      quickStat: undefined,
      reportScope: undefined,
      reportWhere: undefined,
      bundleView: 'bundled',
    });
  }, [onFilterChange, exitSmartSearch]);

  // LEVERAGE: pattern filter-descriptor-table — the legacy dimensions below still duplicate
  // "is-active / label / clear" three ways (toolbar controls, activeFilterCount, activeFilterChips).
  // The `where` tag filters already come from WHERE_TAG_FILTERS (lib/ticketWhereFilters.ts); moving
  // the legacy dimensions onto the same descriptor shape would collapse all three.
  // Active-filter chips (candidate #1): one removable chip per applied filter,
  // shown above the table so what's filtering is always visible. Labels reuse the
  // already-localized field/value strings; removal clears just that dimension.
  const activeFilterChips = useMemo(() => {
    const chips: Array<{ key: string; label: string; onRemove: () => void }> = [];
    const boardLabel = t('fields.board', 'Board');
    const categoryLabel = t('fields.category', 'Category');

    selectedBoards.forEach((boardId) => {
      const name = boardId === NO_BOARD_VALUE
        ? t('boardPicker.noBoard', 'No board')
        : boards.find((b) => b.board_id === boardId)?.board_name ?? boardLabel;
      chips.push({
        key: `board:${boardId}`,
        label: `${boardLabel}: ${name}`,
        onRemove: () => handleBoardSelect(selectedBoards.filter((id) => id !== boardId), excludedBoards),
      });
    });
    excludedBoards.forEach((boardId) => {
      const name = boards.find((b) => b.board_id === boardId)?.board_name ?? boardLabel;
      chips.push({
        key: `board-ex:${boardId}`,
        label: `${boardLabel} ≠ ${name}`,
        onRemove: () => handleBoardSelect(selectedBoards, excludedBoards.filter((id) => id !== boardId)),
      });
    });

    if (selectedContact) {
      const contactLabel = t('fields.contact', 'Contact');
      const name = contactOptions.find((c) => c.contact_name_id === selectedContact)?.full_name ?? contactLabel;
      chips.push({
        key: `contact:${selectedContact}`,
        label: `${contactLabel}: ${name}`,
        onRemove: () => handleContactSelect(''),
      });
    }

    selectedAssignees.forEach((userId) => {
      const u = userId === TICKET_ASSIGNEE_ME ? undefined : initialUsers.find((x) => x.user_id === userId);
      const name = userId === TICKET_ASSIGNEE_ME ? t('filters.me', 'Me') : u ? `${u.first_name ?? ''} ${u.last_name ?? ''}`.trim() || t('fields.assignedTo', 'Assigned to') : t('fields.assignedTo', 'Assigned to');
      chips.push({
        key: `assignee:${userId}`,
        label: name,
        onRemove: () => { const rest = selectedAssignees.filter((id) => id !== userId); onFilterChange({ assignedToIds: rest.length > 0 ? rest : undefined }); },
      });
    });
    selectedTeams.forEach((teamId) => {
      const name = teams.find((x) => x.team_id === teamId)?.team_name ?? t('fields.team', 'Team');
      chips.push({
        key: `team:${teamId}`,
        label: name,
        onRemove: () => { const rest = selectedTeams.filter((id) => id !== teamId); onFilterChange({ assignedTeamIds: rest.length > 0 ? rest : undefined }); },
      });
    });
    if (includeUnassigned) {
      chips.push({ key: 'unassigned', label: t('filters.unassigned', 'Unassigned'), onRemove: () => onFilterChange({ includeUnassigned: false }) });
    }

    if (selectedStatus !== TICKET_STATUS_FILTER_OPEN) {
      const label = statusOptions.find((o) => o.value === selectedStatus)?.label ?? selectedStatus;
      chips.push({ key: 'status', label: `${t('fields.status', 'Status')}: ${label}`, onRemove: () => onFilterChange({ statusId: TICKET_STATUS_FILTER_OPEN, showOpenOnly: true }) });
    }

    if (selectedResponseState !== 'all') {
      const map: Record<string, string> = {
        awaiting_client: t('responseState.awaitingClient', 'Awaiting client'),
        awaiting_internal: t('responseState.awaitingInternal', 'Awaiting internal'),
        none: t('dashboard.filters.noResponseState', 'No response state'),
      };
      chips.push({ key: 'response', label: `${t('fields.responseState', 'Response state')}: ${map[selectedResponseState] ?? selectedResponseState}`, onRemove: () => onFilterChange({ responseState: undefined }) });
    }

    if (selectedPriority !== 'all') {
      const label = priorityOptions.find((o) => o.value === selectedPriority)?.label ?? selectedPriority;
      chips.push({ key: 'priority', label: `${t('fields.priority', 'Priority')}: ${label}`, onRemove: () => onFilterChange({ priorityId: 'all' }) });
    }

    if (selectedDueDateFilter !== 'all') {
      const dateStr = dueDateFilterValue ? formatDate(dueDateFilterValue, { dateStyle: 'medium' }) : '';
      const map: Record<string, string> = {
        overdue: t('dashboard.filters.overdue', 'Overdue'),
        today: t('dashboard.filters.dueToday', 'Due today'),
        upcoming: t('dashboard.filters.dueNext7Days', 'Due next 7 days'),
        before: dueDateFilterValue ? t('dashboard.filters.beforeDateSelected', 'Before {{date}}', { date: dateStr }) : t('dashboard.filters.beforeDate', 'Before date...'),
        after: dueDateFilterValue ? t('dashboard.filters.afterDateSelected', 'After {{date}}', { date: dateStr }) : t('dashboard.filters.afterDate', 'After date...'),
        no_due_date: t('dashboard.filters.noDueDate', 'No due date'),
      };
      chips.push({ key: 'due', label: `${t('fields.dueDate', 'Due date')}: ${map[selectedDueDateFilter] ?? selectedDueDateFilter}`, onRemove: () => onFilterChange({ dueDateFilter: undefined, dueDateFrom: undefined, dueDateTo: undefined }) });
    }

    if (allowSlaStatusFilter && selectedSlaStatus !== 'all') {
      const map: Record<string, string> = {
        has_sla: t('dashboard.filters.hasSla', 'Has SLA'),
        no_sla: t('dashboard.filters.noSla', 'No SLA'),
        on_track: t('dashboard.filters.onTrack', 'On track'),
        breached: t('dashboard.filters.breached', 'Breached'),
        paused: t('dashboard.filters.paused', 'Paused'),
      };
      chips.push({ key: 'sla', label: `${t('fields.slaStatus', 'SLA status')}: ${map[selectedSlaStatus] ?? selectedSlaStatus}`, onRemove: () => onFilterChange({ slaStatusFilter: undefined }) });
    }

    if (selectedSeatResponsibility) {
      chips.push({
        key: 'responsibility',
        label: `${t('dashboard.responsibility.filter', 'Responsibility')}: ${seatResponsibilityLabel(t, selectedSeatResponsibility)}`,
        onRemove: () => onFilterChange({ where: setSeatResponsibilityFilter(selectedWhere, null) }),
      });
    }

    selectedCategories.forEach((categoryId) => {
      const name = categories.find((c) => c.category_id === categoryId)?.category_name ?? categoryLabel;
      chips.push({
        key: `cat:${categoryId}`,
        label: `${categoryLabel}: ${name}`,
        onRemove: () => handleCategorySelect(selectedCategories.filter((id) => id !== categoryId), excludedCategories),
      });
    });
    excludedCategories.forEach((categoryId) => {
      const name = categories.find((c) => c.category_id === categoryId)?.category_name ?? categoryLabel;
      chips.push({
        key: `cat-ex:${categoryId}`,
        label: `${categoryLabel} ≠ ${name}`,
        onRemove: () => handleCategorySelect(selectedCategories, excludedCategories.filter((id) => id !== categoryId)),
      });
    });

    selectedTags.forEach((tag) => {
      chips.push({
        key: `tag:${tag}`,
        label: `#${tag}`,
        onRemove: () => { const rest = selectedTags.filter((x) => x !== tag); onFilterChange({ tags: rest.length > 0 ? rest : undefined }); },
      });
    });

    whereFilterChips(
      selectedWhere,
      (descriptor, valueId) => {
        if ('tags' in descriptor.options) {
          return whereTagDefinitions[descriptor.path as 'contact.tags' | 'client.tags'].find((d) => d.tag_id === valueId)?.tag_text;
        }
        if ('clients' in descriptor.options) {
          // Still resolving: a neutral ellipsis, never the id. Resolved-but-missing falls through
          // to the descriptor's "Unknown client" label.
          return clientNames.clients[valueId]?.client_name ?? (clientNames.unresolved.has(valueId) ? undefined : '…');
        }
        if ('contactGroups' in descriptor.options) return whereContactGroupLabelById.get(valueId);
        return whereLocationLabelById.get(valueId);
      },
      (descriptor) => t(descriptor.labelKey, descriptor.defaultLabel),
      WHERE_FILTERS,
      (descriptor) => descriptor.unknownValue ? t(descriptor.unknownValue.labelKey, descriptor.unknownValue.defaultLabel) : undefined,
    ).forEach((chip) => {
      chips.push({
        key: chip.key,
        label: chip.label,
        onRemove: () => handleWhereChange(chip.clear()),
      });
    });

    return chips.map((chip) => ({
      ...chip,
      removeLabel: t('filters.removeFilterChip', 'Remove filter: {{label}}', { label: chip.label }),
    }));
  }, [selectedBoards, excludedBoards, boards, selectedContact, contactOptions, selectedAssignees, initialUsers, selectedTeams, teams, includeUnassigned, selectedStatus, statusOptions, selectedResponseState, selectedPriority, priorityOptions, selectedDueDateFilter, dueDateFilterValue, allowSlaStatusFilter, selectedSlaStatus, selectedCategories, excludedCategories, categories, selectedTags, selectedWhere, whereTagDefinitions, whereLocationLabelById, whereContactGroupLabelById, clientNames, handleWhereChange, handleBoardSelect, handleContactSelect, handleCategorySelect, onFilterChange, t]);

  // One control per `where` descriptor row; the row's options source picks the control, and its
  // placement picks the toolbar row. Every change goes through handleWhereChange.
  const renderWhereFilter = (descriptor: WhereFilterDescriptor) => {
    const selection = getWhereTagSelection(selectedWhere, descriptor.path);
    const onChange = (next: WhereSelection | null) =>
      handleWhereChange(setWhereTagSelection(selectedWhere, descriptor.path, next));
    if ('tags' in descriptor.options) {
      return (
        <WhereTagFilter
          key={descriptor.path}
          id={`${id}-where-${descriptor.options.tags}-tags`}
          label={t(descriptor.labelKey, descriptor.defaultLabel)}
          definitions={whereTagDefinitions[descriptor.path as 'contact.tags' | 'client.tags']}
          selection={selection}
          onChange={onChange}
        />
      );
    }
    if ('clients' in descriptor.options) {
      return (
        <WhereClientFilter
          key={descriptor.path}
          id={`${id}-where-client`}
          searchClients={searchClientsForPicker}
          selection={selection}
          onChange={onChange}
          filterState={clientFilterState}
          onFilterStateChange={handleClientFilterStateChange}
          clientTypeFilter={clientTypeFilter}
          onClientTypeFilterChange={handleClientTypeFilterChange}
        />
      );
    }
    if ('contactGroups' in descriptor.options) {
      return (
        <WhereContactGroupFilter
          key={descriptor.path}
          id={`${id}-where-contact-group`}
          label={t(descriptor.labelKey, descriptor.defaultLabel)}
          options={whereContactGroupOptions}
          selection={selection}
          onChange={onChange}
          unknownLabel={t(descriptor.unknownValue!.labelKey, descriptor.unknownValue!.defaultLabel)}
        />
      );
    }
    return (
      <WhereLocationFilter
        key={descriptor.path}
        id={`${id}-where-${descriptor.options.locations}-location`}
        label={t(descriptor.labelKey, descriptor.defaultLabel)}
        options={whereLocationOptions}
        selection={selection}
        onChange={onChange}
      />
    );
  };

  return (
    <ListPage edge="shell">
    <ReflectionContainer id={id} label="Ticketing dashboard">
      <ListPageHeading
        title={t('dashboard.title', 'Ticketing dashboard')}
        actions={<ListPageActions id={id} controls={<>
            {canOpenReports && (
              <Link
                id="tickets-open-reports"
                href="/msp/reports"
                onClick={event => {
                  if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) onNavigateAway?.();
                }}
                className="inline-flex h-control items-center rounded px-control-x-sm text-sm font-medium text-[rgb(var(--color-primary-600))] underline underline-offset-4"
              >
                {t('dashboard.stats.reports', 'Reports')}
              </Link>
            )}
          <ShareActionsMenu
            id={`${id}-share-actions`}
            disabled={isLoadingMore && !hasSelection}
            tooltip={t('dashboard.shareTooltip', { defaultValue: 'Print, import and export' })}
            actions={[
              {
                id: `${id}-share-print`,
                icon: Printer,
                label: hasSelection
                  ? t('dashboard.print.selectedAction', {
                      count: selectedTicketIds.size,
                      defaultValue: 'Print selected ({{count}})',
                    })
                  : t('dashboard.print.action', 'Print'),
                onSelect: () => { void triggerPrintTickets(); },
                disabled: isPreparingPrint || (!hasSelection && totalCount === 0),
              },
              {
                id: `${id}-share-print-options`,
                icon: Settings2,
                label: t('actions.printOptions', { defaultValue: 'Print options' }),
                onSelect: () => setIsPrintOptionsOpen(true),
              },
              {
                id: `${id}-share-export`,
                icon: Download,
                label: hasSelection
                  ? t('dashboard.exportSelectedAction', {
                      count: selectedTicketIds.size,
                      defaultValue: 'Export selected ({{count}})',
                    })
                  : t('dashboard.exportAction', { defaultValue: 'Export CSV' }),
                onSelect: () => navigateAwayTo('/msp/tickets/export'),
                disabled: !hasSelection,
                separator: true,
              },
              ...(workspaceReadOnly ? [] : [{
                id: `${id}-share-import`,
                icon: Upload,
                label: t('dashboard.importAction', { defaultValue: 'Import CSV' }),
                onSelect: () => navigateAwayTo('/msp/tickets/import'),
              }]),
            ] satisfies ShareAction[]}
          />
        </>} primary={!workspaceReadOnly && (
          <Button id="add-ticket-button" onClick={openQuickAddTicket}>
            {t('dashboard.addTicket', 'Add ticket')}
          </Button>
        )} />}
      />
      <BoardTabStrip
        id={`${id}-board-tabs`}
        tabs={boardTabs}
        value={activeBoardTabId}
        onChange={handleBoardTabSelect}
        changedBoardIds={changedBoardIds}
      />
      {listViewTabs.length > 0 && (
        <>
          <BoardTabStrip
            id={`${id}-list-view-tabs`}
            tabs={listViewTabs}
            value={activeListViewKey}
            onChange={handleListViewSelect}
          />
          {totalCount === 0 && !isLoadingMore && (
            <p id={`${id}-list-view-empty`} className="py-head text-sm text-[rgb(var(--color-text-500))]">
              {t('dashboard.seatViews.empty', {
                view: t(
                  namedViews?.find((view) => view.key === activeListViewKey)?.labelKey ?? 'dashboard.seatViews.all',
                  namedViews?.find((view) => view.key === activeListViewKey)?.defaultLabel ?? 'All',
                ),
                defaultValue: 'No tickets in {{view}} right now.',
              })}
            </p>
          )}
        </>
      )}
      {listCallout ? <React.Fragment key="list-callout">{listCallout}</React.Fragment> : null}
      {showTicketStats && (
        <TicketStatsStrip
          stats={ticketStats}
          active={filterValues.quickStat?.key}
          allowSla={allowSlaStatusFilter}
          loading={Boolean(isLoadingMore || smartSearch.active)}
          onSelect={key => onFilterChange({
            quickStat: key && ticketStats ? { key, asOf: ticketStats.asOf } : undefined,
          }, { pushHistory: true })}
        />
      )}
      {filterValues.reportScope && (
        <div className="mb-block flex flex-wrap items-center gap-toolbar text-sm">
          <span>{t('dashboard.stats.reportFilter', 'Report filter applied')}</span>
          <Button
            id="clear-ticket-report-filter"
            variant="outline"
            size="sm"
            onClick={() => onFilterChange({ reportScope: undefined, reportWhere: undefined }, { pushHistory: true })}
          >
            {t('dashboard.stats.clearReport', 'Clear report filter')}
          </Button>
        </div>
      )}
      <ListCard>
        {(changeCounts.newCount > 0 || changeCounts.updatedCount > 0) && (
          <button id="refresh-ticket-list-changes" type="button" onClick={() => void refreshChangedTickets()} disabled={isLoadingMore}
            className="chip-primary mb-block w-full rounded-md px-3 py-2 text-left text-sm font-medium hover:underline disabled:opacity-60"
            aria-live="polite">
            {changeCounts.newCount > 0 && changeCounts.updatedCount > 0
              ? t(`live.both.${changeCounts.newCount === 1 ? 'oneNew' : 'manyNew'}.${changeCounts.updatedCount === 1 ? 'oneUpdated' : 'manyUpdated'}`,
                  changeCounts.newCount === 1
                    ? changeCounts.updatedCount === 1 ? '1 new ticket and 1 updated ticket' : '1 new ticket and {{updatedCount}} updated tickets'
                    : changeCounts.updatedCount === 1 ? '{{newCount}} new tickets and 1 updated ticket' : '{{newCount}} new tickets and {{updatedCount}} updated tickets', changeCounts)
              : changeCounts.newCount > 0
                ? t(changeCounts.newCount === 1 ? 'live.newOne' : 'live.newMany',
                    changeCounts.newCount === 1 ? '1 new ticket' : '{{count}} new tickets', { count: changeCounts.newCount })
                : t(changeCounts.updatedCount === 1 ? 'live.updatedOne' : 'live.updatedMany',
                    changeCounts.updatedCount === 1 ? '1 ticket updated' : '{{count}} tickets updated', { count: changeCounts.updatedCount })}
          </button>
        )}
        {/* Gated on resolveActiveBoardId via selectedBoard rather than on a
            second board-selection derivation: the highlighted tab, the
            board-scoped status options and this header must agree by
            construction, not by two places happening to compute the same thing. */}
        {activeBoard && (
          <BoardHeader
            id={`${id}-board-header`}
            board={activeBoard}
            stats={boardStats?.[activeBoard.board_id as string] ?? null}
            identity={boardIdentities?.[activeBoard.board_id as string] ?? null}
            t={t as (key: string, fallback: string) => string}
          />
        )}
        <ListToolbarSurface density={densityClasses}>
          <ReflectionContainer id={`${id}-filters`} label="Ticket DashboardFilters">
            <div className="space-y-head">
              {/* Candidate #1: always-visible search + Filters toggle + density */}
              <ListToolbarRow>
                <ListToolbarSearchInput
                  id={`${id}-search-tickets-input`}
                  placeholder={smartSearchAvailable
                    ? t('filters.searchSmart', 'Search tickets and comments… Enter for smart search')
                    : t('filters.search', 'Search tickets and comments...')}
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && smartSearchAvailable && searchQuery.trim().length > 0) {
                      e.preventDefault();
                      runSmartSearch(searchQuery);
                    } else if (e.key === 'Escape' && smartSearch.active) {
                      e.preventDefault();
                      setSearchQuery('');
                    }
                  }}
                />
                {smartSearchAvailable && (
                  <Button
                    id={`${id}-smart-search-run`}
                    variant={smartSearch.active ? 'soft' : 'outline'}
                    onClick={() => runSmartSearch(searchQuery)}
                    disabled={searchQuery.trim().length === 0}
                    className="shrink-0 flex items-center gap-1.5"
                    title={t('smartSearch.runTitle', 'Score the filtered tickets against this query')}
                  >
                    <Sparkles className="h-4 w-4" />
                    {t('smartSearch.run', 'Smart search')}
                  </Button>
                )}
                <ListToolbarFiltersToggle
                  id={`${id}-toggle-filters`}
                  open={showFilters}
                  activeCount={activeFilterCount}
                  label={t('filters.button', 'Filters')}
                  onToggle={() => setShowFilters((v) => !v)}
                />
                <ListToolbarResetButton
                  id='reset-filters'
                  active={isFiltered}
                  label={t('resetFilters', 'Reset')}
                  onClick={handleResetFilters}
                />
                <ListToolbarEnd>
                  <div className="flex items-center gap-2 shrink-0">
                    <Label htmlFor={`${id}-bundle-view-toggle`} className={`${densityClasses.tagSize === 'sm' ? 'text-xs' : 'text-sm'} text-gray-600`}>
                      {t('dashboard.bundledToggle', 'Bundled')}
                    </Label>
                    <Switch
                      id={`${id}-bundle-view-toggle`}
                      checked={bundleView === 'bundled'}
                      onCheckedChange={(checked) => onFilterChange({ bundleView: checked ? 'bundled' : 'individual' })}
                      size={densityClasses.tagSize}
                    />
                  </div>
                  <div className="h-6 w-px bg-gray-200 mx-1 shrink-0" />
                  {renderListViewPicker?.(searchQuery)}
                  {viewPresentation && onViewPresentationChange && (
                    <TicketViewMenu
                      id={`${id}-view-menu`}
                      view={viewPresentation}
                      onChange={onViewPresentationChange}
                      isDirty={viewIsDirty}
                      canManageDefaults={canManageViewDefaults}
                      scope={selectedBoard ? 'board' : 'tenant'}
                      onSaveDefault={handleSaveDefaultView}
                      onResetDefault={handleResetDefaultView}
                      hasStoredDefault={hasStoredDefaultView}
                      isSaving={isSavingView}
                      t={t as (key: string, fallback: string) => string}
                    />
                  )}
                </ListToolbarEnd>
              </ListToolbarRow>

              <ListFilterChips chips={activeFilterChips} />

              {showFilters && (
              <ListFilterPanel>
              {/* Row 1: Primary filters */}
              <ListFilterRow density={densityClasses}>
                <BoardFilterPicker
                  id={`${id}-board-picker`}
                  boards={boards}
                  selectedBoards={selectedBoards}
                  excludedBoards={excludedBoards}
                  onSelect={handleBoardSelect}
                  filterState={boardFilterState}
                  onFilterStateChange={(state) => onFilterChange({ boardFilterState: state })}
                  placeholder={t('filters.board', 'Filter by board')}
                  multiSelect={true}
                  showExclude={true}
                  showReset={true}
                  allowEmpty={true}
                  className="text-sm min-w-[200px]"
                />
                {whereFiltersFor('primary').map(renderWhereFilter)}
                <ContactPicker
                  id="contact-picker"
                  data-automation-id={`${id}-contact-picker`}
                  contacts={visibleContactOptions}
                  value={selectedContact ?? ''}
                  onValueChange={handleContactSelect}
                  // Belt to the braces of the scoped fetch: even a mid-flight
                  // option list cannot offer another client's contact.
                  clientId={scopedClientId ?? undefined}
                  placeholder={t('dashboard.filters.allContacts', 'All contacts')}
                  buttonWidth="fit"
                  className="text-sm min-w-[180px]"
                />
                <MultiUserAndTeamPicker
                    id={`${id}-assignee-filter`}
                    users={initialUsers}
                    values={selectedAssignees}
                    onValuesChange={(values) => onFilterChange({ assignedToIds: values.length > 0 ? values : undefined })}
                    teams={teams}
                    teamValues={selectedTeams}
                    onTeamValuesChange={(values) => onFilterChange({ assignedTeamIds: values.length > 0 ? values : undefined })}
                    getUserAvatarUrlsBatch={getUserAvatarUrlsBatchAction}
                    getTeamAvatarUrlsBatch={getTeamAvatarUrlsBatchAction}
                    filterMode={true}
                    includeUnassigned={includeUnassigned}
                    onUnassignedChange={(value) => onFilterChange({ includeUnassigned: value })}
                    pinnedOptions={assigneePinnedOptions}
                    placeholder={t('dashboard.filters.allAssignees', 'All assignees')}
                    showSearch={true}
                    compactDisplay={true}
                  />
                <CustomSelect
                  data-automation-id={`${id}-status-select`}
                  options={statusOptions}
                  value={selectedStatus}
                  onValueChange={(value) => onFilterChange({ statusId: value, showOpenOnly: isTicketStatusOpenFilter(value) })}
                  placeholder={t('dashboard.filters.selectStatus', 'Select status')}
                />
                {displaySettings?.responseStateTrackingEnabled !== false && (
                  <CustomSelect
                    data-automation-id={`${id}-response-state-select`}
                    options={[
                      { value: 'all', label: t('dashboard.filters.allResponseStates', 'All response states') },
                      { value: 'awaiting_client', label: t('responseState.awaitingClient', 'Awaiting client') },
                      { value: 'awaiting_internal', label: t('responseState.awaitingInternal', 'Awaiting internal') },
                      { value: 'none', label: t('dashboard.filters.noResponseState', 'No response state') },
                    ]}
                    value={selectedResponseState}
                    onValueChange={(value) => onFilterChange({ responseState: value !== 'all' ? value as ITicketListFilters['responseState'] : undefined })}
                    placeholder={t('dashboard.filters.responseState', 'Response state')}
                  />
                )}
                <PrioritySelect
                  id={`${id}-priority-select`}
                  options={priorityOptions}
                  value={selectedPriority}
                  onValueChange={(value) => onFilterChange({ priorityId: value })}
                  placeholder={t('filters.allPriorities', 'All priorities')}
                />
                <div className="flex items-center gap-1">
                  <CustomSelect
                    data-automation-id={`${id}-due-date-filter`}
                    options={[
                      { value: 'all', label: t('dashboard.filters.allDueDates', 'All due dates') },
                      { value: 'overdue', label: t('dashboard.filters.overdue', 'Overdue') },
                      { value: 'today', label: t('dashboard.filters.dueToday', 'Due today') },
                      { value: 'upcoming', label: t('dashboard.filters.dueNext7Days', 'Due next 7 days') },
                      { value: 'before', label: dueDateFilterValue && selectedDueDateFilter === 'before'
                        ? t('dashboard.filters.beforeDateSelected', 'Before {{date}}', { date: formatDate(dueDateFilterValue, { dateStyle: 'medium' }) })
                        : t('dashboard.filters.beforeDate', 'Before date...') },
                      { value: 'after', label: dueDateFilterValue && selectedDueDateFilter === 'after'
                        ? t('dashboard.filters.afterDateSelected', 'After {{date}}', { date: formatDate(dueDateFilterValue, { dateStyle: 'medium' }) })
                        : t('dashboard.filters.afterDate', 'After date...') },
                      { value: 'no_due_date', label: t('dashboard.filters.noDueDate', 'No due date') },
                    ]}
                    value={selectedDueDateFilter}
                    onValueChange={(value) => {
                      const update: Partial<ITicketListFilters> = {
                        dueDateFilter: value !== 'all' ? value as ITicketListFilters['dueDateFilter'] : undefined,
                      };
                      if (value !== 'before' && value !== 'after') {
                        update.dueDateFrom = undefined;
                        update.dueDateTo = undefined;
                      }
                      onFilterChange(update);
                    }}
                    placeholder={t('dashboard.filters.dueDate', 'Due date')}
                    className="w-fit min-w-[140px]"
                  />
                  {(selectedDueDateFilter === 'before' || selectedDueDateFilter === 'after') && (
                    <DatePicker
                      id={`${id}-due-date-filter-value`}
                      value={dueDateFilterValue}
                      onChange={(date) => {
                        onFilterChange({
                          dueDateFrom: selectedDueDateFilter === 'after' && date ? date.toISOString() : undefined,
                          dueDateTo: selectedDueDateFilter === 'before' && date ? date.toISOString() : undefined,
                        });
                      }}
                      placeholder={t('dashboard.filters.pickDate', 'Pick date')}
                    />
                  )}
                </div>
                {allowSlaStatusFilter && (
                  <CustomSelect
                    data-automation-id={`${id}-sla-status-filter`}
                    options={[
                      { value: 'all', label: t('dashboard.filters.allSlaStatus', 'All SLA status') },
                      { value: 'has_sla', label: t('dashboard.filters.hasSla', 'Has SLA') },
                      { value: 'no_sla', label: t('dashboard.filters.noSla', 'No SLA') },
                      { value: 'on_track', label: t('dashboard.filters.onTrack', 'On track') },
                      { value: 'breached', label: t('dashboard.filters.breached', 'Breached') },
                      { value: 'paused', label: t('dashboard.filters.paused', 'Paused') },
                    ]}
                    value={selectedSlaStatus}
                    onValueChange={(value) => onFilterChange({ slaStatusFilter: value !== 'all' ? value as ITicketListFilters['slaStatusFilter'] : undefined })}
                    placeholder={t('dashboard.filters.slaStatus', 'SLA status')}
                  />
                )}
                {seatResponsibilityOffered && (
                  <CustomSelect
                    data-automation-id={`${id}-responsibility-filter`}
                    options={[
                      { value: 'all', label: t('dashboard.responsibility.all', 'All responsibility') },
                      { value: 'client_it', label: seatResponsibilityLabel(t, 'client_it') },
                      { value: 'msp', label: seatResponsibilityLabel(t, 'msp') },
                    ]}
                    value={selectedSeatResponsibility ?? 'all'}
                    onValueChange={(value) => onFilterChange({
                      where: setSeatResponsibilityFilter(selectedWhere, value === 'client_it' || value === 'msp' ? value : null),
                    })}
                    placeholder={t('dashboard.responsibility.filter', 'Responsibility')}
                  />
                )}
              </ListFilterRow>

              {/* Row 2: Category, tags */}
              <div className={`flex items-center flex-wrap ${densityClasses.filterGap}`}>
                <div className={`contents ${densityClasses.filterControlClass}`}>
                <CategoryPicker
                  id={`${id}-category-picker`}
                  categories={categories}
                  selectedCategories={selectedCategories}
                  excludedCategories={excludedCategories}
                  onSelect={handleCategorySelect}
                  placeholder={t('filters.category', 'Filter by category')}
                  multiSelect={true}
                  showExclude={true}
                  showReset={true}
                  allowEmpty={true}
                  className="text-sm min-w-[200px]"
                  onAddNew={() => setIsQuickAddCategoryOpen(true)}
                />
                <QuickAddCategory
                  isOpen={isQuickAddCategoryOpen}
                  onClose={() => setIsQuickAddCategoryOpen(false)}
                  onCategoryCreated={(newCategory) => {
                    setCategories((prevCategories) => {
                      const existingIndex = prevCategories.findIndex((category) => category.category_id === newCategory.category_id);
                      if (existingIndex >= 0) {
                        const nextCategories = [...prevCategories];
                        nextCategories[existingIndex] = newCategory;
                        return nextCategories;
                      }
                      return [...prevCategories, newCategory];
                    });
                    onFilterChange({
                      categoryId: undefined,
                      categoryIds: [newCategory.category_id],
                      excludeCategoryIds: excludedCategories.filter((categoryId) => categoryId !== newCategory.category_id),
                    });
                    setIsQuickAddCategoryOpen(false);
                  }}
                  preselectedBoardId={selectedBoard || undefined}
                  categories={categories}
                  boards={boards}
                />
                <TagFilter
                  tags={allUniqueTags}
                  selectedTags={selectedTags}
                  onToggleTag={(tag: string) => {
                    const newTags = selectedTags.includes(tag)
                      ? selectedTags.filter(t => t !== tag)
                      : [...selectedTags, tag];
                    onFilterChange({ tags: newTags.length > 0 ? newTags : undefined });
                  }}
                  onClearTags={() => onFilterChange({ tags: undefined })}
                />
                {whereFiltersFor('secondary').map(renderWhereFilter)}
                </div>
              </div>
              </ListFilterPanel>
              )}
            </div>
          </ReflectionContainer>
        </ListToolbarSurface>

        <div className={`${densityClasses.filterPadding} pt-0`}>
        {/* The smart search panel owns its run: an ordinary-list refresh (a chip
            change, pagination, or a background fetch) must not unmount it, or it
            would restart its stream over whatever scope it remounts with. Only
            the ordinary table gets the loading spinner, and only when it has no rows
            to show yet: once rows exist, later fetches (sort, filter, refresh, paging)
            keep the DataTable mounted so view state such as "Show all" survives. */}
        {isLoadingMore && !smartSearch.active && ticketsWithIds.length === 0 ? (
          <Spinner size="md" className="h-32 w-full" />
        ) : (
          <>
            {(showSelectAllBanner || allMatchingMode) && (
              <Alert variant="info" className="mb-block">
                <AlertDescription className="flex items-center w-full">
                  {allMatchingMode ? (
                    <span className="text-sm">
                      {t('dashboard.selection.allMatchingSelected', {
                        count: totalCount,
                        defaultValue: totalCount === 1
                          ? 'All {{count}} ticket matching your filters are selected.'
                          : 'All {{count}} tickets matching your filters are selected.',
                      })}{' '}
                      <button
                        onClick={clearSelection}
                        className="font-semibold text-primary-600 hover:text-primary-700 hover:underline cursor-pointer bg-transparent border-none p-0"
                      >
                        {t('dashboard.selection.clear', 'Clear selection')}
                      </button>
                    </span>
                  ) : (
                    <span className="text-sm">
                      {t('dashboard.selection.pageSelected', {
                        count: visibleTicketIds.length,
                        defaultValue: visibleTicketIds.length === 1
                          ? 'All {{count}} ticket on this page are selected.'
                          : 'All {{count}} tickets on this page are selected.',
                      })}{' '}
                      <button
                        onClick={handleSelectAllMatchingTickets}
                        className="font-semibold text-primary-600 hover:text-primary-700 hover:underline cursor-pointer bg-transparent border-none p-0"
                      >
                        {t('dashboard.selection.selectAllMatching', {
                          count: totalCount,
                          defaultValue: totalCount === 1
                            ? 'Select all {{count}} ticket matching your filters'
                            : 'Select all {{count}} tickets matching your filters',
                        })}
                      </button>
                    </span>
                  )}
                </AlertDescription>
              </Alert>
            )}
            <ShortcutActiveRegion id="tickets-shortcut-region" className={`outline-none transition-opacity ${isLoadingMore && !smartSearch.active ? 'opacity-60 pointer-events-none' : ''}`} aria-busy={isLoadingMore && !smartSearch.active}>
              {smartSearch.active ? (
                <SmartSearchResults<ITicketListFilters, ITicketListItem, TicketSmartSearchRowMetadata>
                  // Each run is a fresh panel: the old one unmounts, so its
                  // in-flight hydration cannot report into the new run.
                  key={smartSearch.runToken}
                  id={id}
                  entity="ticket"
                  i18nNamespace="features/tickets"
                  scope={smartSearch.scope ?? smartSearchFilters}
                  query={smartSearch.query}
                  runToken={smartSearch.runToken}
                  scopeStale={smartSearchFiltersStale}
                  onRerun={rerunSmartSearch}
                  columns={columns}
                  relevanceColumnIndex={1}
                  rowId={smartSearchRowId}
                  hydrateRows={hydrateSmartSearchRows}
                  rowClassName={(record: ITicketListItem) =>
                    `${densityClasses.tableRowDensity} cursor-pointer outline-none focus:outline-none focus-visible:outline-none focus-within:outline-none focus-visible:ring-0 hover:!bg-table-hover ${record.ticket_id && selectedTicketIds.has(record.ticket_id)
                      ? '!bg-table-selected'
                      : ''}`
                  }
                  onRowClick={(record: ITicketListItem) => {
                    if (record.ticket_id) {
                      handleTicketClick(record.ticket_id);
                    }
                  }}
                  onVisibleRowsChange={handleVisibleRowsChange}
                  onRowsChange={mergeSmartSearchRows}
                  onRowMetadata={handleSmartSearchRowMetadata}
                  onExit={exitSmartSearch}
                />
              ) : (
              <DataTable
                {...withDataAutomationId({ id: `${id}-tickets-table` })}
                id={`${id}-tickets-table`}
                persistPageSize={false}
                data={ticketsWithIds}
                columns={columns}
                pagination={true}
                currentPage={currentPage}
                onPageChange={onPageChange}
                pageSize={pageSize}
                totalItems={totalCount}
                onItemsPerPageChange={onPageSizeChange}
                rowClassName={(record: ITicketListItem) =>
                  `${densityClasses.tableRowDensity} cursor-pointer outline-none focus:outline-none focus-visible:outline-none focus-within:outline-none focus-visible:ring-0 hover:!bg-table-hover ${record.ticket_id && selectedTicketIds.has(record.ticket_id)
                    ? '!bg-table-selected'
                    : ''}`
                }
                onRowClick={(record: ITicketListItem) => {
                  if (record.ticket_id) {
                    handleTicketClick(record.ticket_id);
                  }
                }}
                onVisibleRowsChange={handleVisibleRowsChange}
                manualSorting={true}
                sortBy={sortBy}
                sortDirection={sortDirection}
                onSortChange={handleTableSortChange}
                columnSizing={columnSizing}
                onColumnSizingChange={onColumnSizingChange}
              />
              )}
            </ShortcutActiveRegion>
          </>
        )}
        </div>
      </ListCard>

      <div className="app-print-root app-print-only">
        <PrintableTable
          title={hasSelection
            ? t('dashboard.print.selectedTitle', {
                count: selectedTicketIds.size,
                defaultValue: 'Selected tickets ({{count}})',
              })
            : t('dashboard.print.title', 'Tickets')
          }
          subtitle={t('dashboard.print.subtitle', {
            count: printTickets?.length ?? 0,
            defaultValue: '{{count}} tickets',
          })}
          rows={printTickets ?? []}
          columns={selectedTicketPrintColumns}
          getRowKey={(ticket) => ticket.ticket_id ?? ticket.ticket_number}
          emptyMessage={t('dashboard.print.noTickets', 'No tickets to print')}
          className="tickets-print-table"
        />
      </div>

      <PrintOptionsDialog
        id={`${id}-print-options-dialog`}
        open={isPrintOptionsOpen}
        onOpenChange={setIsPrintOptionsOpen}
        title={hasSelection
          ? t('dashboard.print.optionsDialog.selectedTitle', {
              count: selectedTicketIds.size,
              defaultValue: 'Print options ({{count}} selected)',
            })
          : t('dashboard.print.optionsDialog.title', { defaultValue: 'Print options' })
        }
        description={t('dashboard.print.optionsDialog.description', {
          defaultValue: 'Choose which columns to include when printing tickets.',
        })}
        columns={printColumns}
        selectedColumnKeys={selectedTicketPrintColumnKeys}
        onSelectedColumnKeysChange={setSelectedTicketPrintColumnKeys}
        onReset={resetSelectedTicketPrintColumnKeys}
        onPrint={() => triggerPrintTickets()}
        isPrinting={isPreparingPrint}
        printLabel={hasSelection
          ? t('dashboard.print.selectedAction', {
              count: selectedTicketIds.size,
              defaultValue: 'Print selected ({{count}})',
            })
          : t('dashboard.print.action', 'Print')
        }
      />

      {(() => {
        const bulkMoveFooter = (
          <div className="flex justify-end space-x-2">
            <Button
              id={`${id}-bulk-move-cancel`}
              variant="outline"
              onClick={handleBulkMoveClose}
              disabled={isBulkMoving}
            >
              {t('actions.cancel', 'Cancel')}
            </Button>
            <Button
              id={`${id}-bulk-move-confirm`}
              onClick={handleConfirmBulkMove}
              disabled={isBulkMoving || isLoadingDestinationStatuses || !selectedDestinationBoardId || !selectedDestinationStatusId || destinationBoardStatuses.length === 0 || destinationStatusError.length > 0}
            >
              {isBulkMoving
                ? t('bulk.move.submitting', 'Moving...')
                : t('bulk.move.confirm', {
                  count: selectedTicketIdsArray.length,
                  defaultValue: selectedTicketIdsArray.length === 1 ? 'Move {{count}} ticket' : 'Move {{count}} tickets',
                })}
            </Button>
          </div>
        );
        return (
      <Dialog
        isOpen={isBulkMoveDialogOpen && hasSelection}
        onClose={handleBulkMoveClose}
        id={`${id}-bulk-move-dialog`}
        title={t('bulk.move.dialogTitle', 'Move selected tickets')}
        footer={bulkMoveFooter}
      >
        <DialogContent>
          {bulkMoveErrors.length > 0 && (
            <Alert variant="destructive" className="mb-4">
              <AlertDescription>
                <p className="font-medium">{t('bulk.move.failedItemsHeading', 'The following tickets could not be moved:')}</p>
                <ul className="mt-2 space-y-1">
                  {bulkMoveErrors.map(error => {
                    const detail = selectedTicketDetails.find(item => item.ticket_id === error.ticketId);
                    const label = detail?.ticket_number || detail?.title || error.ticketId;
                    return (
                      <li key={error.ticketId}>
                        <span className="font-medium">{label}</span>: {error.message}
                      </li>
                    );
                  })}
                </ul>
              </AlertDescription>
            </Alert>
          )}
          {destinationStatusError && (
            <Alert variant="warning" className="mb-4">
              <AlertDescription>
                {destinationStatusError}
              </AlertDescription>
            </Alert>
          )}
          <div className="mb-4 space-y-1">
            <p className="text-gray-600">
              {t('bulk.move.description', 'Select a destination board and status, then confirm moving the selected tickets.')}
            </p>
          </div>
          <div className="mb-4 space-y-3">
            <div>
              <div className="text-sm font-medium text-gray-700 mb-1">{t('bulk.move.destinationBoard', 'Destination board')}</div>
              <CustomSelect
                id={`${id}-bulk-move-board`}
                value={selectedDestinationBoardId}
                options={boards
                  .filter((board): board is IBoard & { board_id: string } => typeof board.board_id === 'string')
                  .filter((board) => !board.is_inactive)
                  .map((board) => ({
                    value: board.board_id,
                    label: board.board_name ?? t('bulk.move.unnamedBoard', 'Unnamed board'),
                  }))}
                onValueChange={(value) => void handleBulkMoveBoardChange(value)}
                placeholder={t('bulk.move.selectDestinationBoard', 'Select destination board...')}
              />
            </div>
            <div>
              <div className="text-sm font-medium text-gray-700 mb-1">{t('bulk.move.destinationStatus', 'Destination status')}</div>
              <CustomSelect
                id={`${id}-bulk-move-status`}
                value={selectedDestinationStatusId}
                options={destinationBoardStatuses}
                onValueChange={(value) => setSelectedDestinationStatusId(value)}
                disabled={isLoadingDestinationStatuses || destinationBoardStatuses.length === 0}
                placeholder={t('bulk.move.selectDestinationStatus', 'Select destination status...')}
              />
            </div>
          </div>
          <div className="mb-4">
            <TicketNotificationSuppressionControl
              idPrefix={`${id}-bulk-move-notification-suppression`}
              value={bulkMoveNotificationSuppression}
              onChange={setBulkMoveNotificationSuppression}
              disabled={isBulkMoving}
            />
          </div>
          <div className="max-h-60 overflow-y-auto rounded-md border border-gray-200">
            {selectedTicketDetails.length > 0 ? (
              <ul>
                {selectedTicketDetails.map(detail => (
                  <li key={detail.ticket_id} className="border-b border-gray-200 px-4 py-2 last:border-b-0">
                    <span className="font-medium text-gray-700">
                      {detail.ticket_number || detail.title || detail.ticket_id}
                    </span>
                    {detail.title && detail.ticket_number && (
                      <span className="ml-2 text-sm text-gray-500">{detail.title}</span>
                    )}
                    {detail.client_name && (
                      <span className="ml-2 text-sm text-gray-400">· {detail.client_name}</span>
                    )}
                  </li>
                ))}
              </ul>
            ) : (
              <div className="px-4 py-3 text-sm text-gray-500">
                {t('bulk.move.noTicketsSelected', 'No tickets selected.')}
              </div>
            )}
          </div>
        </DialogContent>
      </Dialog>
        );
      })()}

      {(() => {
        const bulkDeleteFooter = (
          <div className="flex justify-end space-x-2">
            <Button
              id={`${id}-bulk-delete-cancel`}
              variant="outline"
              onClick={handleBulkDeleteClose}
              disabled={isBulkDeleting}
            >
              {t('actions.cancel', 'Cancel')}
            </Button>
            <Button
              id={`${id}-bulk-delete-confirm`}
              variant="destructive"
              onClick={handleConfirmBulkDelete}
              disabled={isBulkDeleting || selectedTicketIdsArray.length === 0}
            >
              {isBulkDeleting
                ? t('bulk.delete.submitting', 'Deleting...')
                : t('bulk.delete.button', {
                  count: selectedTicketIdsArray.length,
                  defaultValue: selectedTicketIdsArray.length === 1 ? 'Delete {{count}} ticket' : 'Delete {{count}} tickets',
                })}
            </Button>
          </div>
        );
        return (
      <Dialog
        isOpen={isBulkDeleteDialogOpen && hasSelection}
        onClose={handleBulkDeleteClose}
        id={`${id}-bulk-delete-dialog`}
        title={t('bulk.delete.dialogTitle', 'Delete selected tickets')}
        footer={bulkDeleteFooter}
      >
        <DialogContent>
          {bulkDeleteErrors.length > 0 && (
            <Alert variant="destructive" className="mb-4">
              <AlertDescription>
                <p className="font-medium">{t('bulk.delete.failedItemsHeading', 'The following tickets could not be deleted:')}</p>
                <ul className="mt-2 space-y-1">
                  {bulkDeleteErrors.map(error => {
                    const detail = selectedTicketDetails.find(item => item.ticket_id === error.ticketId);
                    const label = detail?.ticket_number || detail?.title || error.ticketId;
                    return (
                      <li key={error.ticketId}>
                        <span className="font-medium">{label}</span>: {error.message}
                      </li>
                    );
                  })}
                </ul>
              </AlertDescription>
            </Alert>
          )}
          <p className="text-gray-600">
            {t('bulk.delete.confirm', {
              count: selectedTicketIdsArray.length,
              defaultValue: selectedTicketIdsArray.length === 1
                ? 'Are you sure you want to delete this ticket? This action cannot be undone.'
                : 'Are you sure you want to delete these {{count}} tickets? This action cannot be undone.',
            })}
          </p>
          <div className="mt-4 max-h-60 overflow-y-auto rounded-md border border-gray-200">
            {selectedTicketDetails.length > 0 ? (
              <ul>
                {selectedTicketDetails.map(detail => (
                  <li key={detail.ticket_id} className="border-b border-gray-200 px-4 py-2 last:border-b-0">
                    <span className="font-medium text-gray-700">
                      {detail.ticket_number || detail.title || detail.ticket_id}
                    </span>
                    {detail.title && detail.ticket_number && (
                      <span className="ml-2 text-sm text-gray-500">{detail.title}</span>
                    )}
                    {detail.client_name && (
                      <span className="ml-2 text-sm text-gray-400">· {detail.client_name}</span>
                    )}
                  </li>
                ))}
              </ul>
            ) : (
              <div className="px-4 py-3 text-sm text-gray-500">
                {t('bulk.delete.noTicketsSelected', 'No tickets selected.')}
              </div>
            )}
          </div>
        </DialogContent>
      </Dialog>
        );
      })()}

      {batchDuplicateSourceId && (
        <BatchDuplicateTicketDialog
          sourceTicketId={batchDuplicateSourceId}
          isOpen
          onClose={() => setBatchDuplicateSourceId(null)}
          onCompleted={() => onFilterChange({})}
        />
      )}
      {seatHandoffDirection && (
        <BulkHandoffDialog
          id={id}
          isOpen={isBulkHandoffOpen && hasSelection}
          direction={seatHandoffDirection}
          tickets={selectedHandoffTickets}
          onClose={() => setIsBulkHandoffOpen(false)}
          onHandedOver={handleBulkHandoffDone}
        />
      )}
      <BulkBundleDialog
        id={id}
        isOpen={isBundleDialogOpen}
        onClose={() => setIsBundleDialogOpen(false)}
        initialTicketIds={selectedTicketIdsArray}
        knownRows={[tickets, smartSearchRows]}
        onBundled={() => { clearSelection(); onFilterChange({}); }}
      />
      <BulkTicketActionBar
        idPrefix={`${id}-bulk`}
        count={selectedTicketIds.size}
        showMove={canUpdateTickets}
        showBundle={canUpdateTickets}
        showAssign={canUpdateTickets}
        showStatus={canUpdateTickets}
        showPriority={canUpdateTickets}
        showTags={canUpdateTickets}
        showDueDate={canUpdateTickets}
        showDelete={!workspaceReadOnly}
        // The list offers a direction only to a reader the bulk action accepts (it checks ticket:update itself), so
        // this does not lean on canUpdateTickets: that comes from a role-permission read a seat technician cannot make.
        handoffDirection={workspaceReadOnly ? undefined : seatHandoffDirection}
        onHandoff={() => setIsBulkHandoffOpen(true)}
        statusDisabled={!selectedTicketsSharedBoardId}
        statusDisabledTitle={isResolvingSelectedBoards
          ? t('bulk.actionBar.statusResolvingBoards', 'Checking the boards of selected tickets…')
          : t('bulk.actionBar.statusDisabledMultiBoard', 'Selected tickets are on different boards')}
        onMove={() => {
          setBulkMoveErrors([]);
          setSelectedDestinationBoardId('');
          setDestinationBoardStatuses([]);
          setSelectedDestinationStatusId('');
          setDestinationStatusError('');
          setBulkMoveNotificationSuppression(defaultNotificationSuppression());
          setIsBulkMoveDialogOpen(true);
        }}
        onBundle={() => {
          setIsBundleDialogOpen(true);
        }}
        onAssign={() => {
          navigateAwayTo('/msp/tickets/bulk-assign');
        }}
        onStatus={() => {
          navigateAwayTo('/msp/tickets/bulk-status');
        }}
        onPriority={() => {
          navigateAwayTo('/msp/tickets/bulk-priority');
        }}
        onTags={() => {
          navigateAwayTo('/msp/tickets/bulk-tags');
        }}
        onDueDate={() => {
          navigateAwayTo('/msp/tickets/bulk-due-date');
        }}
        onDelete={() => {
          setBulkDeleteErrors([]);
          setIsBulkDeleteDialogOpen(true);
        }}
        onPrintLabels={() => setIsPrintLabelsOpen(true)}
        onClear={clearSelection}
      />
      {isPrintLabelsOpen && (
        <LabelPrintDialog
          isOpen={isPrintLabelsOpen}
          onClose={() => setIsPrintLabelsOpen(false)}
          labelClass="ticket-work-tag"
          ids={selectedTicketIdsArray}
          idPrefix={`${id}-print-labels`}
        />
      )}
    </ReflectionContainer>
    </ListPage>
  );
};

export default TicketingDashboard;
