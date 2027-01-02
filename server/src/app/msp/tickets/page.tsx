import { readTicketPopulationParams } from '@alga-psa/shared/lib/ticketQuery/ticketPopulation';
import { loadAccessibleReports } from '@/lib/reportsHubAccess';
import { getConsolidatedTicketListData } from '@alga-psa/tickets/actions/optimizedTicketActions';
import { getCurrentUser, getCurrentUserPermissions, getUserPreference } from '@alga-psa/user-composition/actions';
import { getTicketingDisplaySettings } from '@alga-psa/tickets/actions/ticketDisplaySettings';
import { getTeams, isTeamActionError } from '@alga-psa/teams/actions';
import type { ITag, ITicketListFilters, ListViewCollection, ListViewSummary } from '@alga-psa/types';
import { projectUserForPicker, projectUserForTicketPage } from '@alga-psa/types';
import MspTicketsPageClient from '@alga-psa/msp-composition/tickets/MspTicketsPageClient';
import { getSmartSearchAvailability } from '@enterprise/lib/actions/smartSearchActions';
import {
  findBoardById,
  getBoardIdentities,
  getBoardListStats,
} from '@alga-psa/tickets/actions/board-actions/boardActions';
import { listTicketFilterContactGroups, listTicketFilterLocations } from '@alga-psa/tickets/actions/clientLookupActions';
import { checkCurrentUserPermissions } from '@alga-psa/auth/actions/permissionActions';
import { listListViews } from '@alga-psa/list-views/actions/listViewActions';
import { LIST_VIEW_URL_PARAM } from '@alga-psa/list-views/lib/registry';
import type { TicketListViewFilters } from '@alga-psa/list-views/lib/definitions/tickets';
import { checkTagPermissions, getAllTags } from '@alga-psa/tags/actions/tagActions';
import { ticketListViewFilters } from '@alga-psa/tickets/lib/ticketListViewAdapter';
import { getSingleClientScope } from '@alga-psa/tickets/lib/ticketWhereFilters';
import {
  isTicketListSortKey,
  isTicketStatusOpenFilter,
  TICKET_STATUS_FILTER_OPEN,
} from '@alga-psa/tickets/lib';
import { foldLegacyClientId, normalizeAssignedToIds } from '@alga-psa/tickets/lib/ticketFilterUtils';
import {
  hasBoardFilterParam,
  hasTicketViewFilterParams,
  TICKETS_LAST_ACTIVE_BOARD_SETTING,
} from '@alga-psa/tickets/lib/boardTabs';
import {
  buildBoardArrivalFilters,
  resolveTicketViewSettings,
  sanitizeStoredTicketView,
  validateCapturedFilters,
} from '@alga-psa/tickets/lib/ticketViewSettings';
import { getServerTranslation } from '@alga-psa/ui/lib/i18n/serverOnly';
import { getCurrentTenantProduct } from '@/lib/productAccess';
import { getWorkspaceReadOnly } from '@/lib/co-managed/workspaceReadOnly';
import { CoManagedCalloutStrip } from '@/components/co-managed/CoManagedCalloutStrip';
import type { Metadata } from 'next';

export async function generateMetadata(): Promise<Metadata> {
  const { t } = await getServerTranslation(undefined, 'metadata');

  return {
    title: t('msp.tickets.title', { defaultValue: 'Tickets' }),
  };
}

interface TicketsPageProps {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}

const TICKETS_PAGE_SIZE_SETTING = 'tickets_list_page_size';
const TICKETS_LIST_KEY = 'tickets';

/** The list's neutral starting state — what a named view is layered over. */
const NEUTRAL_LIST_FILTERS: Partial<ITicketListFilters> = {
  statusId: TICKET_STATUS_FILTER_OPEN,
  priorityId: 'all',
  showOpenOnly: true,
  boardFilterState: 'active',
  bundleView: 'bundled',
  searchQuery: '',
  sortBy: 'entered_at',
  sortDirection: 'desc',
};

function isReturnedActionError(value: unknown): value is { actionError: string } | { permissionError: string } {
  const candidate = value as Record<string, unknown>;
  return (
    typeof value === 'object' &&
    value !== null &&
    (
      typeof candidate.actionError === 'string' ||
      typeof candidate.permissionError === 'string'
    )
  );
}

export default async function TicketsPage({ searchParams }: TicketsPageProps) {
  try {
    const user = await getCurrentUser();
    const productCode = await getCurrentTenantProduct();
    const allowSlaStatusFilter = productCode === 'psa';
    const useAlgaDeskQuickAddForm = productCode === 'algadesk';
    if (!user) {
      // In dev, redirect unauthenticated users to login
      // This avoids rendering a 200 with an error message
      // and matches expected NextAuth behavior
      const { redirect } = await import('next/navigation');
      redirect('/auth/signin?callbackUrl=%2Fmsp%2Ftickets');
    }

    // Decided on the server so the Smart search affordance is right on first
    // paint. The CE stub answers false; any failure hides it.
    const smartSearchAvailable = await getSmartSearchAvailability('ticket')
      .then((result) => result?.available === true)
      .catch(() => false);

    // Await searchParams as required in Next.js 15
    const params = await searchParams;

    const searchString = new URLSearchParams(
      Object.entries(params ?? {}).flatMap(([key, value]): [string, string][] => {
        if (value === undefined) return [];
        return Array.isArray(value) ? value.map(item => [key, item]) : [[key, value]];
      })
    ).toString();

    const population = readTicketPopulationParams(new URLSearchParams(searchString), allowSlaStatusFilter);
    if (population.invalidReportLink) {
      const { t } = await getServerTranslation(undefined, 'features/tickets');
      return <p role="alert">{t('filters.invalidReportLink', 'This report link is invalid. Open the report to get a new link.')}</p>;
    }

    // Parse pagination parameters
    const page = params?.page && typeof params.page === 'string' ? parseInt(params.page, 10) : 1;
    // Read whether or not the URL overrides it: the list's preference hook is
    // handed this value, and so never spends getCurrentUser + getUserPreference
    // of its own on mount to learn what is already in hand here.
    const savedPageSize = await getUserPreference(user!.user_id, TICKETS_PAGE_SIZE_SETTING).catch(() => null);
    const storedPageSize = typeof savedPageSize === 'number' && Number.isFinite(savedPageSize) && savedPageSize > 0
      ? savedPageSize
      : null;
    let pageSize = 10;
    if (params?.pageSize && typeof params.pageSize === 'string') {
      const parsed = parseInt(params.pageSize, 10);
      if (Number.isFinite(parsed) && parsed > 0) {
        pageSize = parsed;
      }
    } else if (storedPageSize) {
      // No URL override — honor the user's saved preference so SSR data
      // matches what the client will display.
      pageSize = storedPageSize;
    }

    // Parse search parameters into filter values
    const filtersFromURL: Partial<ITicketListFilters> = {};

    if (params?.boardId && typeof params.boardId === 'string') {
      filtersFromURL.boardId = params.boardId;
    }
    if (params?.boardIds && typeof params.boardIds === 'string') {
      const boardIds = params.boardIds.split(',').filter(id => id.trim().length > 0);
      if (boardIds.length > 0) {
        filtersFromURL.boardIds = boardIds;
      }
    }
    if (params?.excludeBoardIds && typeof params.excludeBoardIds === 'string') {
      const excludeBoardIds = params.excludeBoardIds.split(',').filter(id => id.trim().length > 0);
      if (excludeBoardIds.length > 0) {
        filtersFromURL.excludeBoardIds = excludeBoardIds;
      }
    }
    if (params?.clientId && typeof params.clientId === 'string') {
      filtersFromURL.clientId = params.clientId;
    }
    if (params?.contactId && typeof params.contactId === 'string') {
      filtersFromURL.contactId = params.contactId;
    }
    if (params?.statusId && typeof params.statusId === 'string') {
      filtersFromURL.statusId = params.statusId;
    }
    if (params?.priorityId && typeof params.priorityId === 'string') {
      filtersFromURL.priorityId = params.priorityId;
    }
    if (params?.categoryId && typeof params.categoryId === 'string') {
      filtersFromURL.categoryId = params.categoryId;
    }
    if (params?.categoryIds && typeof params.categoryIds === 'string') {
      const categoryIds = params.categoryIds.split(',').filter(id => id.trim().length > 0);
      if (categoryIds.length > 0) {
        filtersFromURL.categoryIds = categoryIds;
      }
    }
    if (params?.excludeCategoryIds && typeof params.excludeCategoryIds === 'string') {
      const excludeCategoryIds = params.excludeCategoryIds.split(',').filter(id => id.trim().length > 0);
      if (excludeCategoryIds.length > 0) {
        filtersFromURL.excludeCategoryIds = excludeCategoryIds;
      }
    }
    if (params?.searchQuery && typeof params.searchQuery === 'string') {
      filtersFromURL.searchQuery = params.searchQuery;
    }
    if (params?.boardFilterState && typeof params.boardFilterState === 'string') {
      const boardFilterState = params.boardFilterState;
      if (boardFilterState === 'active' || boardFilterState === 'inactive' || boardFilterState === 'all') {
        filtersFromURL.boardFilterState = boardFilterState;
      }
    }
    if (params?.tags) {
      const normalizeTags = (raw: string | string[]) => {
        const values = Array.isArray(raw) ? raw : raw.split(',');
        const decoded = values
          .map(tag => (typeof tag === 'string' ? decodeURIComponent(tag) : String(tag)).trim())
          .filter(tag => tag.length > 0);
        return Array.from(new Set(decoded));
      };

      filtersFromURL.tags = normalizeTags(params.tags);
    }
    if (params?.assignedToIds && typeof params.assignedToIds === 'string') {
      // The CSV comes straight off the URL; only well-formed assignee ids may
      // reach ticketListFiltersSchema (uuid array) or the list query throws.
      const assignedTo = normalizeAssignedToIds(params.assignedToIds);
      if (assignedTo.assignedToIds) {
        filtersFromURL.assignedToIds = assignedTo.assignedToIds;
      }
      if (assignedTo.includeUnassigned) {
        filtersFromURL.includeUnassigned = true;
      }
    }
    if (params?.assignedTeamIds && typeof params.assignedTeamIds === 'string') {
      const assignedTeamIds = params.assignedTeamIds.split(',').filter(id => id.trim().length > 0);
      if (assignedTeamIds.length > 0) {
        filtersFromURL.assignedTeamIds = assignedTeamIds;
      }
    }
    if (params?.includeUnassigned === 'true') {
      filtersFromURL.includeUnassigned = true;
    }
    // Parse due date filter from URL
    if (params?.dueDateFilter && typeof params.dueDateFilter === 'string') {
      const allowedDueDateFilters = ['all', 'overdue', 'upcoming', 'today', 'no_due_date', 'before', 'after', 'custom'] as const;
      if ((allowedDueDateFilters as readonly string[]).includes(params.dueDateFilter)) {
        filtersFromURL.dueDateFilter = params.dueDateFilter as ITicketListFilters['dueDateFilter'];
      }
    }
    // Parse due date range values from URL
    if (params?.dueDateFrom && typeof params.dueDateFrom === 'string') {
      filtersFromURL.dueDateFrom = params.dueDateFrom;
    }
    if (params?.dueDateTo && typeof params.dueDateTo === 'string') {
      filtersFromURL.dueDateTo = params.dueDateTo;
    }
    if (params?.responseState && typeof params.responseState === 'string') {
      const allowedResponseStates = ['all', 'awaiting_client', 'awaiting_internal', 'none'] as const;
      if ((allowedResponseStates as readonly string[]).includes(params.responseState)) {
        filtersFromURL.responseState = params.responseState as ITicketListFilters['responseState'];
      }
    }
    if (allowSlaStatusFilter && params?.slaStatusFilter && typeof params.slaStatusFilter === 'string') {
      const allowedSlaStatuses = ['all', 'has_sla', 'no_sla', 'on_track', 'breached', 'paused'] as const;
      if ((allowedSlaStatuses as readonly string[]).includes(params.slaStatusFilter)) {
        filtersFromURL.slaStatusFilter = params.slaStatusFilter as ITicketListFilters['slaStatusFilter'];
      }
    }
    if (params?.sortBy && typeof params.sortBy === 'string') {
      if (isTicketListSortKey(params.sortBy)) {
        filtersFromURL.sortBy = params.sortBy;
      }
    }
    if (params?.sortDirection && typeof params.sortDirection === 'string') {
      const sortDirection = params.sortDirection.toLowerCase();
      if (sortDirection === 'asc' || sortDirection === 'desc') {
        filtersFromURL.sortDirection = sortDirection;
      }
    }
    if (params?.listView && typeof params.listView === 'string') {
      // A named view of the list; the server offers it only to a caller entitled to it and ignores any other key.
      filtersFromURL.listView = params.listView;
    }
    if (params?.bundleView && typeof params.bundleView === 'string') {
      const bundleView = params.bundleView;
      if (bundleView === 'bundled' || bundleView === 'individual') {
        filtersFromURL.bundleView = bundleView;
      }
    }

    // ── Board memory, resolved before first paint ──────────────────────────
    //
    // The remembered board tab used to be restored by a client effect that fired
    // once the preference resolved — a second list fetch, a board that visibly
    // jumped a beat after the list had already rendered, and a
    // history.replaceState late enough to land *after* a ticket click and bounce
    // the user back to the list. Resolving it here means first paint is already
    // the remembered board and nothing re-writes history on arrival.
    //
    // A URL that names a board still wins outright, and a URL carrying filter
    // intent still outranks the board's stored view: a shared link is about
    // *these tickets*, not about the board's usual way of looking at them.
    const hasPopulation = Boolean(population.reportScope || population.quickStat);
    Object.assign(filtersFromURL, population);
    // A legacy `?clientId=` is a v2 filter: fold it into the client.id `where` row (the explicit
    // row wins), so old links open with the client selected in "Any of" mode.
    const foldedFromURL = foldLegacyClientId(filtersFromURL);
    delete filtersFromURL.clientId;
    if (foldedFromURL.where) filtersFromURL.where = foldedFromURL.where;

    // ── The opening named view, resolved before first paint ────────────────
    //
    // Same defect as the board memory, one layer up: the picker loaded the
    // list's views from the browser and then *applied* the opening view, which
    // meant a second full list fetch for data this page had already sent, 3.8 s
    // into the serial server-action queue. Resolution happens here, so the one
    // fetch below is already the view the user asked for and the picker opens
    // with it marked active.
    //
    // Precedence is the hook's, unchanged: `?view=` → the personal default
    // (unless the URL already states the list's filters) → the baseline.
    const viewsResult = await listListViews(TICKETS_LIST_KEY).catch(() => null);
    // No access to views on this list (or a failed read) is an empty picker,
    // which is exactly what the hook's own failure path produces.
    const listViewCollection: ListViewCollection<TicketListViewFilters> =
      viewsResult && !isReturnedActionError(viewsResult)
        ? (viewsResult as ListViewCollection<TicketListViewFilters>)
        : { views: [], defaultViewId: null, canShare: false };

    const requestedViewId = !hasPopulation && typeof params?.[LIST_VIEW_URL_PARAM] === 'string'
      ? (params[LIST_VIEW_URL_PARAM] as string).trim()
      : '';
    const resolvedViewId = requestedViewId
      || (hasTicketViewFilterParams(searchString) ? '' : listViewCollection.defaultViewId ?? '');
    const appliedView: ListViewSummary<TicketListViewFilters> | null = resolvedViewId
      ? listViewCollection.views.find(view => view.view_id === resolvedViewId) ?? null
      : null;
    // A `?view=` the collection does not list — private to someone else,
    // deleted, or simply wrong — is left to the picker, which looks it up and
    // reports it as it always has.
    const viewResolvedHere = !(requestedViewId && !appliedView);

    if (appliedView) {
      const viewFilters = validateCapturedFilters(
        ticketListViewFilters(appliedView.settings, {
          ...NEUTRAL_LIST_FILTERS,
          bundleView: filtersFromURL.bundleView ?? 'bundled',
        }),
        // No universes to validate against before the list's options are
        // loaded: unknown means "cannot validate", never "drop" — the same
        // compromise the board's stored view is read under below. The list
        // finishes the job on arrival: useListViews holds a seeded view against
        // the live ids, and drops (and reports) anything that no longer exists.
        {},
        // Pseudo-filters, not ids: they must survive validation untouched.
        [TICKET_STATUS_FILTER_OPEN, 'all'],
      );
      if (!allowSlaStatusFilter) {
        delete viewFilters.slaStatusFilter;
      }
      // A named view is a full snapshot, board scope included, so it replaces
      // what the URL and the remembered board say rather than refining it —
      // which is what applying one in the picker does today.
      for (const key of Object.keys(filtersFromURL) as (keyof ITicketListFilters)[]) {
        delete filtersFromURL[key];
      }
      Object.assign(filtersFromURL, viewFilters);
      if (typeof appliedView.settings.pageSize === 'number' && appliedView.settings.pageSize > 0) {
        pageSize = appliedView.settings.pageSize;
      }
    }

    // Hoisted out of the list fetch below: the board's stored view resolves
    // through the tenant layer, so both must be in hand before the filters the
    // list is fetched with are decided.
    const [displaySettings, rememberedBoardId] = await Promise.all([
      getTicketingDisplaySettings(),
      (hasPopulation || hasBoardFilterParam(searchString))
        ? Promise.resolve(null)
        : getUserPreference(user!.user_id, TICKETS_LAST_ACTIVE_BOARD_SETTING).catch(() => null),
    ]);

    const storedBoardId = typeof rememberedBoardId === 'string' ? rememberedBoardId.trim() : '';
    // A named view carries its own board scope, so when one applies the
    // remembered tab has already been superseded (it is still remembered, and
    // still written as the user moves around — just not re-applied here).
    if (storedBoardId && !appliedView) {
      // A stored board that no longer exists (or is no longer readable) is
      // ignored rather than rendering a tab that cannot be there — the same
      // 'board-unavailable' rule the client resolver applied.
      const board = await findBoardById(storedBoardId).catch(() => undefined);
      if (board && !isReturnedActionError(board) && board.board_id) {
        filtersFromURL.boardIds = [board.board_id];

        if (!hasTicketViewFilterParams(searchString)) {
          const resolvedView = resolveTicketViewSettings({
            board: sanitizeStoredTicketView(board.list_view_settings),
            tenant: sanitizeStoredTicketView(displaySettings?.list),
          });
          const arrivalFilters = buildBoardArrivalFilters({
            baseline: {
              statusId: TICKET_STATUS_FILTER_OPEN,
              priorityId: 'all',
              showOpenOnly: true,
              boardFilterState: 'active',
              bundleView: 'bundled',
              searchQuery: '',
              sortBy: 'entered_at',
              sortDirection: 'desc',
            },
            boardSelection: {
              boardIds: [board.board_id],
              statusId: TICKET_STATUS_FILTER_OPEN,
              showOpenOnly: true,
            },
            viewFilters: validateCapturedFilters(
              resolvedView.filters,
              {},
              // Pseudo-filters, not ids: they must survive validation untouched.
              [TICKET_STATUS_FILTER_OPEN, 'all'],
            ),
          });
          if (!allowSlaStatusFilter) {
            delete arrivalFilters.slaStatusFilter;
          }
          Object.assign(filtersFromURL, arrivalFilters);
        }
      }
    }

    // Apply defaults for missing parameters
    const initialFilters: Partial<ITicketListFilters> = {
      boardFilterState: 'active',
      statusId: TICKET_STATUS_FILTER_OPEN,
      priorityId: 'all',
      bundleView: 'bundled',
      sortBy: filtersFromURL.sortBy ?? 'entered_at',
      sortDirection: filtersFromURL.sortDirection ?? 'desc',
      ...filtersFromURL
    };

    // Create full filter object for data fetching
    const fetchFilters: ITicketListFilters = {
      reportScope: initialFilters.reportScope,
      reportWhere: initialFilters.reportWhere,
      quickStat: initialFilters.quickStat,
      boardId: initialFilters.boardId || undefined,
      boardIds: initialFilters.boardIds || undefined,
      excludeBoardIds: initialFilters.excludeBoardIds || undefined,
      statusId: initialFilters.statusId || TICKET_STATUS_FILTER_OPEN,
      priorityId: initialFilters.priorityId || 'all',
      categoryId: initialFilters.categoryId || undefined,
      categoryIds: initialFilters.categoryIds || undefined,
      excludeCategoryIds: initialFilters.excludeCategoryIds || undefined,
      clientId: initialFilters.clientId || undefined,
      contactId: initialFilters.contactId || undefined,
      searchQuery: initialFilters.searchQuery || '',
      boardFilterState: initialFilters.boardFilterState || 'active',
      showOpenOnly: isTicketStatusOpenFilter(initialFilters.statusId),
      tags: initialFilters.tags || undefined,
      assignedToIds: initialFilters.assignedToIds || undefined,
      assignedTeamIds: initialFilters.assignedTeamIds || undefined,
      includeUnassigned: initialFilters.includeUnassigned || undefined,
      dueDateFilter: initialFilters.dueDateFilter || undefined,
      dueDateFrom: initialFilters.dueDateFrom || undefined,
      dueDateTo: initialFilters.dueDateTo || undefined,
      responseState: initialFilters.responseState || undefined,
      slaStatusFilter: initialFilters.slaStatusFilter || undefined,
      sortBy: initialFilters.sortBy || 'entered_at',
      sortDirection: initialFilters.sortDirection || 'desc',
      bundleView: initialFilters.bundleView || 'bundled',
      listView: initialFilters.listView || undefined,
      where: initialFilters.where || undefined,
    };

    // Fetch consolidated data for the ticket list with initial filters and pagination
    const [consolidatedData, teams, userPermissions] = await Promise.all([
      getConsolidatedTicketListData(fetchFilters, page, pageSize, true),
      getTeams().catch(() => []),
      getCurrentUserPermissions().catch(() => [] as string[])
    ]);

    // A lapsed or ended co-managed workspace keeps reading its tickets but loses the write controls.
    // The product code is already in hand, so psa and algadesk tenants never reach the probe at all.
    const workspaceReadOnly = productCode === 'co_managed' ? await getWorkspaceReadOnly() : false;
    const canUpdateTickets = userPermissions.includes('ticket:update') && !workspaceReadOnly;
    const initialTeams = isTeamActionError(teams) ? [] : teams.map((team) => ({
      ...team,
      members: (team.members ?? []).map((member) => ({
        ...projectUserForPicker(member as unknown as Record<string, unknown>),
        roles: member.roles,
        role: member.role,
      })),
    }));

    if (isReturnedActionError(consolidatedData)) {
      const message = 'permissionError' in consolidatedData
        ? consolidatedData.permissionError
        : consolidatedData.actionError;
      return <div id="tickets-error-message">{message}</div>;
    }

    // ── The list's toolbar and header lookups ──────────────────────────────
    //
    // Each of these was a server action the list fired on mount, and Next runs a
    // page's actions strictly one at a time: fifteen small calls on open spent
    // seconds queued behind each other, 65–140 ms of auth and tenant context
    // each before touching a row. They are awaited one after another here
    // rather than in a Promise.all on purpose — the saving is in paying that
    // per-call cost once, and the production coordinator cannot afford another
    // handful of parallel connections per page view.
    //
    // All of it is decoration or presentation: a failed lookup leaves its
    // control empty exactly as the browser-side catch did, and never the page.
    const filterLocationsClientId = getSingleClientScope(fetchFilters.where);
    const initialFilterLocations = await listTicketFilterLocations(filterLocationsClientId)
      .then(rows => (Array.isArray(rows) ? rows : []))
      .catch(() => []);
    const initialFilterContactGroups = await listTicketFilterContactGroups(filterLocationsClientId)
      .then(rows => (Array.isArray(rows) ? rows : []))
      .catch(() => []);
    const initialBoardStats = await getBoardListStats().catch(() => null);
    const initialBoardIdentities = await getBoardIdentities()
      .then(rows => (Array.isArray(rows) ? rows : []))
      .catch(() => null);
    const allTags = await getAllTags()
      .then(tags => (Array.isArray(tags) ? (tags as ITag[]) : null))
      .catch(() => null);
    const ticketTagPermissions = await checkTagPermissions('ticket').catch(() => null);

    // Presentation gates on the view panel's defaults items and the row menu's
    // template items. One batched check instead of the two the browser made
    // (`canManageTicketViewDefaults` plus a four-action `ticket_template`
    // batch), and deliberately this check rather than a lookup in the flat
    // `userPermissions` list above: hasPermission/checkMultiplePermissions
    // answer for the portal the caller is in, which a flattened list of every
    // role's permissions cannot. Every action behind these keeps its own
    // server-side check — these only decide what is offered.
    const gateChecks = await checkCurrentUserPermissions([
      { resource: 'ticket_settings', action: 'update' },
      { resource: 'ticket_template', action: 'read' },
      { resource: 'ticket_template', action: 'create' },
      { resource: 'ticket_template', action: 'update' },
      { resource: 'ticket_template', action: 'delete' },
    ]).catch(() => [] as Array<{ resource: string; action: string; granted: boolean }>);
    const isGranted = (resource: string, action: string) =>
      gateChecks.some(check => check.resource === resource && check.action === action && check.granted);
    const canManageViewDefaults = isGranted('ticket_settings', 'update');
    const templatePermissions = {
      read: isGranted('ticket_template', 'read'),
      create: isGranted('ticket_template', 'create'),
      update: isGranted('ticket_template', 'update'),
      delete: isGranted('ticket_template', 'delete'),
      loaded: true,
    };

    const canOpenReports = await loadAccessibleReports().then(reports => reports.length > 0).catch(() => false);

    return (
      <div id="tickets-page-container" className="bg-[rgb(var(--color-app-ground))] pb-page-edge">
        <MspTicketsPageClient
          consolidatedData={consolidatedData}
          showTicketStats
          canOpenReports={canOpenReports}
          initialFormOptions={consolidatedData.options}
          currentUser={projectUserForTicketPage(user!)}
          initialFilters={initialFilters}
          initialPage={page}
          initialPageSize={pageSize}
          displaySettings={displaySettings}
          initialTeams={initialTeams}
          canUpdateTickets={canUpdateTickets}
          workspaceReadOnly={workspaceReadOnly}
          allowSlaStatusFilter={allowSlaStatusFilter}
          smartSearchAvailable={smartSearchAvailable}
          useAlgaDeskQuickAddForm={useAlgaDeskQuickAddForm}
          initialListViewCollection={listViewCollection}
          initialAppliedListView={viewResolvedHere ? appliedView : undefined}
          initialPageSizePreference={storedPageSize}
          initialLastActiveBoardPreference={
            (hasPopulation || hasBoardFilterParam(searchString))
              ? undefined
              : (typeof rememberedBoardId === 'string' ? rememberedBoardId : null)
          }
          initialFilterLocations={initialFilterLocations}
          initialFilterLocationsClientId={filterLocationsClientId}
          initialFilterContactGroups={initialFilterContactGroups}
          initialBoardStats={initialBoardStats}
          initialBoardIdentities={initialBoardIdentities}
          initialCanManageViewDefaults={canManageViewDefaults}
          initialTemplatePermissions={templatePermissions}
          initialAllTags={allTags}
          initialTagPermissions={ticketTagPermissions}
          listCallout={productCode === 'psa' ? <CoManagedCalloutStrip /> : undefined}
        />
      </div>
    );
  } catch (error) {
    console.error('Error fetching user or tickets:', error);
    const { t } = await getServerTranslation(undefined, 'common');
    return <div id="tickets-error-message">{t('pages.errors.genericError')}</div>;
  }
}

export const dynamic = "force-dynamic";
