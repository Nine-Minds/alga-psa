import {
  TICKET_ASSIGNEE_ME,
  type ITicketListFilters,
  type ListViewAdapter,
  type ListViewSanitizeResult,
  type ListViewSettings,
} from '@alga-psa/types';
import {
  DroppedReferenceCollector,
  TICKET_NAMED_VIEW_EXCLUDED_FILTER_KEYS,
  compactFilters,
  differsByCapture,
  withoutUndefined,
  type TicketListViewFilters,
} from '@alga-psa/list-views';
import { isTicketStatusOpenFilter, TICKET_STATUS_FILTER_OPEN } from './ticketStatusFilter';
import { NO_BOARD_VALUE } from './boardFilterValues';
import {
  TICKET_VIEW_DENSITY_STEP,
  type ResolvedTicketViewSettings,
} from './ticketViewSettings';
import { TICKET_TAG_PATHS, sanitizeTicketWhere } from './ticketWhere';
import { resolveTicketColumnOrder, resolveTicketColumnVisibility } from './ticketColumnCatalog';

/**
 * Named views for the ticket list.
 *
 * Tickets carry three layers of view state: the URL (live filters), the board /
 * tenant default (admin-authored baseline) and now a named view on top. A named
 * view is a full snapshot that replaces the baseline group by group — the same
 * semantics as resolveTicketViewSettings — and, unlike a board default, it
 * carries board scope, so applying "Unassigned in Service Desk" moves to the
 * Service Desk tab.
 */

export interface TicketListLiveState {
  /** The container's activeFilters, including sortBy / sortDirection. */
  filters: Partial<ITicketListFilters>;
  presentation: ResolvedTicketViewSettings;
  pageSize: number;
  /** Controlled column widths; undefined leaves them to the table. */
  columnSizing?: Record<string, number>;
}

export interface TicketListViewContext {
  /** Filters of the list's neutral state (open status, all priorities, …). */
  neutralFilters: () => Partial<ITicketListFilters>;
  /** The board/tenant/catalog view a board tab arrives at (null = All tickets). */
  resolveBaselineForBoard: (boardId: string | null) => ResolvedTicketViewSettings;
  /** Where the list returns to when no named view applies (board default, current board). */
  baseline: (live: TicketListLiveState) => TicketListLiveState;
  /** Universes for sanitize; an absent universe means "cannot validate", never "drop". */
  known: {
    boardIds?: ReadonlySet<string>;
    statusIds?: ReadonlySet<string>;
    priorityIds?: ReadonlySet<string>;
    categoryIds?: ReadonlySet<string>;
    /** Live board-owned copies mapped to the filter's representative category. */
    categoryAliases?: Readonly<Record<string, string>>;
    clientIds?: ReadonlySet<string>;
    userIds?: ReadonlySet<string>;
    teamIds?: ReadonlySet<string>;
    tags?: ReadonlySet<string>;
    /** Tag definition ids by `where` tag path (tags, contact.tags, client.tags). */
    whereTagIds?: Partial<Record<(typeof TICKET_TAG_PATHS)[number], ReadonlySet<string>>>;
  };
}

type TicketViewSettingsEnvelope = ListViewSettings<TicketListViewFilters>;

/** Filters whose `false` is the absence of a constraint (see ticketViewSettings.ts). */
const FALSE_IS_NO_OP = ['includeUnassigned', 'assignedToMe'] as const;

/** Keys the envelope stores elsewhere (sort) or derives on apply (showOpenOnly). */
const NOT_STORED_AS_FILTERS = [
  ...TICKET_NAMED_VIEW_EXCLUDED_FILTER_KEYS,
  'sortBy',
  'sortDirection',
  'showOpenOnly',
] as const;

const DEFAULT_SORT = { by: 'entered_at', direction: 'desc' as const };

/** Pseudo-ids the category filters accept alongside real category ids. */
const CATEGORY_SENTINELS = ['no-category', 'all'];

function boardIdOf(filters: Partial<ITicketListFilters>): string | null {
  if (filters.boardIds?.length === 1) {
    return filters.boardIds[0] === NO_BOARD_VALUE ? null : filters.boardIds[0];
  }
  return filters.boardId ?? null;
}

function normalizeDensity(value: number | undefined): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const clamped = Math.min(100, Math.max(0, value));
  return Math.round(clamped / TICKET_VIEW_DENSITY_STEP) * TICKET_VIEW_DENSITY_STEP;
}

export function captureTicketListView(live: TicketListLiveState): TicketViewSettingsEnvelope {
  const filters = compactFilters(live.filters, {
    exclude: NOT_STORED_AS_FILTERS,
    falseIsNoOp: FALSE_IS_NO_OP,
  }) as TicketListViewFilters;

  const settings: TicketViewSettingsEnvelope = {
    filters,
    sort: {
      by: live.filters.sortBy ?? DEFAULT_SORT.by,
      direction: live.filters.sortDirection ?? DEFAULT_SORT.direction,
    },
    columns: withoutUndefined({
      visibility: { ...live.presentation.columnVisibility },
      order: [...live.presentation.columnOrder],
      sizing: live.columnSizing && Object.keys(live.columnSizing).length > 0
        ? { ...live.columnSizing }
        : undefined,
    }),
    density: live.presentation.densityLevel,
    pageSize: live.pageSize,
  };
  return settings;
}

/**
 * The filter half of applying a named view: the filters (and sort) the list must
 * be fetched with. Exported because the MSP tickets page resolves the opening
 * view on the server, before its one list fetch, and must produce exactly what
 * an apply in the browser would have produced.
 */
export function ticketListViewFilters(
  settings: TicketViewSettingsEnvelope,
  neutralFilters: Partial<ITicketListFilters>,
): Partial<ITicketListFilters> {
  const storedFilters = (settings.filters ?? {}) as Partial<ITicketListFilters>;
  const sort = settings.sort ?? DEFAULT_SORT;
  const statusId = storedFilters.statusId ?? TICKET_STATUS_FILTER_OPEN;
  return {
    ...neutralFilters,
    ...storedFilters,
    statusId,
    showOpenOnly: isTicketStatusOpenFilter(statusId),
    // Search is transient: a view never carries it, and applying one clears it.
    searchQuery: '',
    sortBy: sort.by,
    sortDirection: sort.direction,
  };
}

/**
 * The presentation half: columns and density. Groups the view does not define
 * fall through to `baseline` — the board it lands on — which is the same
 * per-group replacement resolveTicketViewSettings uses.
 */
export function ticketListViewPresentation(
  settings: TicketViewSettingsEnvelope,
  baseline: ResolvedTicketViewSettings,
): ResolvedTicketViewSettings {
  return {
    columnVisibility: settings.columns?.visibility
      ? resolveTicketColumnVisibility(settings.columns.visibility as Record<string, boolean>)
      : baseline.columnVisibility,
    columnOrder: settings.columns?.order
      ? resolveTicketColumnOrder(settings.columns.order)
      : baseline.columnOrder,
    tagsInlineUnderTitle: baseline.tagsInlineUnderTitle,
    densityLevel: normalizeDensity(settings.density) ?? baseline.densityLevel,
    filters: baseline.filters,
  };
}

export function applyTicketListView(
  settings: TicketViewSettingsEnvelope | null,
  live: TicketListLiveState,
  context: TicketListViewContext,
): TicketListLiveState {
  if (!settings) {
    return context.baseline(live);
  }

  const filters = ticketListViewFilters(settings, context.neutralFilters());
  const presentation = ticketListViewPresentation(
    settings,
    context.resolveBaselineForBoard(boardIdOf(filters)),
  );

  return {
    filters,
    presentation,
    pageSize: settings.pageSize ?? live.pageSize,
    // A view without widths hands them back to the table (which keeps whatever
    // is on screen); resizing afterwards then reads as a change to the view.
    columnSizing: settings.columns?.sizing ? { ...settings.columns.sizing } : undefined,
  };
}

export function sanitizeTicketListView(
  settings: TicketViewSettingsEnvelope,
  known: TicketListViewContext['known'],
): ListViewSanitizeResult<TicketListViewFilters> {
  const collector = new DroppedReferenceCollector();
  const filters = { ...(settings.filters ?? {}) } as Partial<ITicketListFilters>;
  const pseudoStatuses = [TICKET_STATUS_FILTER_OPEN, 'all'];
  const aliasCategory = (id: string | undefined) => id === undefined ? undefined : known.categoryAliases?.[id] ?? id;
  const aliasCategories = (ids: string[] | undefined) => ids?.map(id => known.categoryAliases?.[id] ?? id);

  const next: Partial<ITicketListFilters> = withoutUndefined({
    ...filters,
    boardId: collector.keepScalar('boardId', filters.boardId, known.boardIds),
    boardIds: collector.keepList('boardIds', filters.boardIds, known.boardIds, [NO_BOARD_VALUE]),
    excludeBoardIds: collector.keepList('excludeBoardIds', filters.excludeBoardIds, known.boardIds, [NO_BOARD_VALUE]),
    statusId: collector.keepScalar('statusId', filters.statusId, known.statusIds, pseudoStatuses),
    priorityId: collector.keepScalar('priorityId', filters.priorityId, known.priorityIds, ['all']),
    categoryId: collector.keepScalar('categoryId', aliasCategory(filters.categoryId), known.categoryIds, CATEGORY_SENTINELS),
    categoryIds: collector.keepList('categoryIds', aliasCategories(filters.categoryIds), known.categoryIds, CATEGORY_SENTINELS),
    excludeCategoryIds: collector.keepList('excludeCategoryIds', aliasCategories(filters.excludeCategoryIds), known.categoryIds, CATEGORY_SENTINELS),
    clientId: collector.keepScalar('clientId', filters.clientId, known.clientIds),
    assignedToIds: collector.keepList('assignedToIds', filters.assignedToIds, known.userIds, [TICKET_ASSIGNEE_ME]),
    assignedTeamIds: collector.keepList('assignedTeamIds', filters.assignedTeamIds, known.teamIds),
    tags: collector.keepList('tags', filters.tags, known.tags),
    where: undefined,
  });

  // Predicate clauses: malformed ones go, and ids of deleted tags are dropped from the rest.
  if (filters.where) {
    const sanitized = sanitizeTicketWhere(filters.where, known.whereTagIds);
    if (sanitized.where) next.where = sanitized.where;
    for (const entry of sanitized.dropped) collector.recordDropped(entry.field, entry.count);
  }

  return {
    settings: { ...settings, filters: next as TicketListViewFilters },
    dropped: collector.dropped,
  };
}

// Hand-written rather than createTableListViewAdapter: tickets layer a named
// view over the board/tenant default and carry density and a column catalog,
// which the flat table adapter does not model.
export function createTicketListViewAdapter(
  context: TicketListViewContext,
): ListViewAdapter<TicketListLiveState, TicketListViewFilters> {
  const apply = (settings: TicketViewSettingsEnvelope | null, live: TicketListLiveState) =>
    applyTicketListView(settings, live, context);
  return {
    listKey: 'tickets',
    capture: captureTicketListView,
    apply,
    sanitize: (settings) => sanitizeTicketListView(settings, context.known),
    // A board's or everyone's default does not keep column widths, so they do not differ from it.
    differs: (live, settings) => differsByCapture(captureTicketListView, apply, settings ? live : { ...live, columnSizing: undefined }, settings),
  };
}
