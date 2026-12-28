import { TICKET_ASSIGNEE_ME, type ITicketListFilters } from '@alga-psa/types';
import { migrateTicketFilters, TICKET_FILTERS_SCHEMA_VERSION } from '@alga-psa/list-views';
import { normalizeAssignedToIdList } from './ticketFilterUtils';
import { sanitizeTicketWhere } from './ticketWhere';
import {
  TICKET_COLUMNS,
  resolveTicketColumnOrder,
  resolveTicketColumnVisibility,
  type TicketListColumnKey,
} from './ticketColumnCatalog';

/**
 * The missing resolution layer under board-level view configuration.
 *
 * A board's view is a *document*, not a bag of columns, and the same document
 * already exists one layer up at `tenant_settings.ticket_display_settings.list`.
 * This module is the single place the three layers are stacked:
 *
 *     boards.list_view_settings  →  tenant ticket_display_settings.list  →  TICKET_COLUMNS catalog
 *
 * Every surface resolves through here — the dashboard, the board settings
 * preview, the tenant display-settings screen — so a board's view and the
 * tenant's view can never be computed two different ways. The client-portal and
 * MSP client/contact ticket surfaces get tenant-only resolution by simply not
 * passing a `board`, which is the layering expressing scope rather than a
 * branch at each call site.
 *
 * Plain data: no JSX, not "use server", so it is importable from components,
 * server actions and the column builder alike (matching ticketColumnCatalog.ts).
 */

/** Density slider default when neither board nor tenant expresses one. */
export const TICKET_VIEW_DENSITY_DEFAULT = 50;
/** Density slider step; a stored value is snapped to it on resolve. */
export const TICKET_VIEW_DENSITY_STEP = 10;

export interface TicketViewSettings {
  columnVisibility?: Partial<Record<TicketListColumnKey, boolean>>;
  /** Sparse: unlisted catalog keys keep catalog order and are appended. */
  columnOrder?: TicketListColumnKey[];
  tagsInlineUnderTitle?: boolean;
  /** 0..100, step 10 — matches the existing density slider. */
  densityLevel?: number;
  /** Captured list filters; CAPTURE_EXCLUDED_FILTER_KEYS are stripped before persist. */
  filters?: Partial<ITicketListFilters>;
  /**
   * Version of the stored filter shape (see ticketFilterMigration.ts). Absent means v1. Writes
   * always stamp the current version; reads migrate older documents.
   */
  schemaVersion?: number;
}

/** A view with every layer applied — nothing optional left to decide. */
export interface ResolvedTicketViewSettings {
  columnVisibility: Record<TicketListColumnKey, boolean>;
  columnOrder: TicketListColumnKey[];
  tagsInlineUnderTitle: boolean;
  densityLevel: number;
  filters: Partial<ITicketListFilters>;
}

/**
 * Filter keys never captured into a saved view.
 *
 * A single exported constant so capture and every test of capture read the same
 * list — the alternative is an inline literal that drifts the first time a key
 * is added.
 *
 * - board scope (`boardId`/`boardIds`/`excludeBoardIds`/`boardFilterState`) *is*
 *   the tab. Capturing it would let a board's default view scope that board to a
 *   different board — a saved view that navigates you away from itself.
 * - `searchQuery` is transient. A stray search string must not become permanent
 *   for every user of the board.
 */
export const CAPTURE_EXCLUDED_FILTER_KEYS = [
  'boardId',
  'boardIds',
  'excludeBoardIds',
  'boardFilterState',
  'searchQuery',
  'reportScope',
  'reportWhere',
  'invalidReportLink',
  'quickStat',
] as const satisfies readonly (keyof ITicketListFilters)[];

export type CaptureExcludedFilterKey = (typeof CAPTURE_EXCLUDED_FILTER_KEYS)[number];

const EXCLUDED_KEY_SET: ReadonlySet<string> = new Set(CAPTURE_EXCLUDED_FILTER_KEYS);

/**
 * Boolean filters whose `false` is the *absence* of a constraint rather than a
 * constraint of its own. Capturing them as `false` would store "do not include
 * unassigned" as a positive assertion — indistinguishable in the document from
 * a deliberate choice, and enough on its own to make a board that has been
 * configured with nothing at all compare as different from its own defaults.
 *
 * `showOpenOnly` is deliberately NOT in this list: it is derived from statusId
 * and `false` there genuinely means "show closed too".
 */
const NO_OP_WHEN_FALSE: ReadonlySet<string> = new Set(['includeUnassigned', 'assignedToMe']);

function normalizeDensityLevel(value: number | undefined): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return undefined;
  }
  const clamped = Math.min(100, Math.max(0, value));
  return Math.round(clamped / TICKET_VIEW_DENSITY_STEP) * TICKET_VIEW_DENSITY_STEP;
}

/**
 * Layer the board document over the tenant document over the catalog.
 *
 * Merging is **group-level, not per-key**: if the board defines
 * `columnVisibility` at all, it replaces the tenant's map entirely rather than
 * deep-merging into it. Capture always writes a complete map, so a per-key merge
 * would buy no expressiveness and would make "the board hides Client" ambiguous
 * with "the board has not decided about Client". `filters` follows the same rule
 * — a board that defines filters owns the whole filter set.
 *
 * A board with `list_view_settings = NULL` (or an absent group inside it) falls
 * through cleanly to the tenant layer, which is what makes "reset to tenant
 * default" a single NULL write rather than a copy of the tenant document.
 */
export function resolveTicketViewSettings(params: {
  board?: TicketViewSettings | null;
  tenant?: TicketViewSettings | null;
}): ResolvedTicketViewSettings {
  const { board, tenant } = params;

  const pick = <K extends keyof TicketViewSettings>(key: K): TicketViewSettings[K] | undefined => {
    const fromBoard = board?.[key];
    if (fromBoard !== undefined && fromBoard !== null) {
      return fromBoard;
    }
    const fromTenant = tenant?.[key];
    return fromTenant !== undefined && fromTenant !== null ? fromTenant : undefined;
  };

  return {
    columnVisibility: resolveTicketColumnVisibility(pick('columnVisibility')),
    columnOrder: resolveTicketColumnOrder(pick('columnOrder')),
    tagsInlineUnderTitle: pick('tagsInlineUnderTitle') ?? true,
    densityLevel: normalizeDensityLevel(pick('densityLevel')) ?? TICKET_VIEW_DENSITY_DEFAULT,
    filters: pick('filters') ?? {},
  };
}

/**
 * The live view, reduced to what is worth storing.
 *
 * Capture reads the real list rather than a parallel settings form, so every
 * filter added to ITicketListFilters in future is defaultable for free — there
 * is no second UI that must be taught about it. That is also why the exclusion
 * list is a deny-list: a new key is captured unless someone decides it should
 * not be.
 */
export function captureTicketViewSettings(view: {
  filters?: Partial<ITicketListFilters>;
  columnVisibility?: Partial<Record<TicketListColumnKey, boolean>>;
  columnOrder?: TicketListColumnKey[];
  tagsInlineUnderTitle?: boolean;
  densityLevel?: number;
}): TicketViewSettings {
  const filters: Partial<ITicketListFilters> = {};
  for (const [key, value] of Object.entries(view.filters ?? {})) {
    if (EXCLUDED_KEY_SET.has(key)) continue;
    if (value === undefined || value === null) continue;
    if (Array.isArray(value) && value.length === 0) continue;
    if (key === 'where' && (value as { clauses?: unknown[] }).clauses?.length === 0) continue;
    if (value === false && NO_OP_WHEN_FALSE.has(key)) continue;
    (filters as Record<string, unknown>)[key] = value;
  }

  const captured: TicketViewSettings = { filters, schemaVersion: TICKET_FILTERS_SCHEMA_VERSION };
  if (view.columnVisibility) {
    captured.columnVisibility = resolveTicketColumnVisibility(view.columnVisibility);
  }
  if (view.columnOrder) {
    captured.columnOrder = resolveTicketColumnOrder(view.columnOrder);
  }
  if (typeof view.tagsInlineUnderTitle === 'boolean') {
    captured.tagsInlineUnderTitle = view.tagsInlineUnderTitle;
  }
  const density = normalizeDensityLevel(view.densityLevel);
  if (density !== undefined) {
    captured.densityLevel = density;
  }
  return captured;
}

/**
 * Coerce a document as it comes off the row into something safe to resolve.
 *
 * This is the read-side counterpart to the strict write schema, and it is
 * deliberately **key-dropping rather than rejecting**. A stored view can be
 * older or newer than the code reading it — a retired column key in
 * `columnVisibility`, a filter key from a later release — and none of that is
 * the document's fault. Validating it all-or-nothing would throw away an
 * otherwise perfectly good saved view over one stale key, which is exactly the
 * tolerance `resolveTicketColumnOrder` was written to provide and would quietly
 * undo it.
 *
 * Deliberately hand-rolled rather than a Zod schema: this runs in the browser on
 * the ticket-list render path, and `z.record(z.string(), z.enum([...]))` *errors* on an
 * unknown key rather than dropping it — the opposite of what is wanted here.
 *
 * Strictness still exists, just at the right end: writes go through
 * `parseTicketViewSettings`, where there is a user to tell.
 */
export function sanitizeStoredTicketView(raw: unknown): TicketViewSettings | null {
  const source = typeof raw === 'string' ? safeJsonParse(raw) : raw;
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    return null;
  }
  const doc = source as Record<string, unknown>;
  const out: TicketViewSettings = {};

  if (doc.columnVisibility && typeof doc.columnVisibility === 'object') {
    const stored = doc.columnVisibility as Record<string, unknown>;
    const visibility: Partial<Record<TicketListColumnKey, boolean>> = {};
    for (const column of TICKET_COLUMNS) {
      const value = stored[column.key];
      if (typeof value === 'boolean') {
        visibility[column.key] = value;
      }
    }
    if (Object.keys(visibility).length > 0) {
      out.columnVisibility = visibility;
    }
  }

  if (Array.isArray(doc.columnOrder)) {
    // resolveTicketColumnOrder already drops keys the catalog no longer knows.
    out.columnOrder = resolveTicketColumnOrder(doc.columnOrder.filter((k): k is string => typeof k === 'string'));
  }

  if (typeof doc.tagsInlineUnderTitle === 'boolean') {
    out.tagsInlineUnderTitle = doc.tagsInlineUnderTitle;
  }

  if (typeof doc.densityLevel === 'number' && Number.isFinite(doc.densityLevel)) {
    out.densityLevel = doc.densityLevel;
  }

  if (doc.filters && typeof doc.filters === 'object' && !Array.isArray(doc.filters)) {
    // Stored under an older filter version: migrate first (VIP keys, path aliases). Legacy tag text
    // stays as it is here; the list codec resolves it at query time.
    const storedVersion = typeof doc.schemaVersion === 'number' ? doc.schemaVersion : 1;
    const storedFilters = migrateTicketFilters(doc.filters as Record<string, unknown>, storedVersion) ?? {};
    const filters: Partial<ITicketListFilters> = {};
    for (const [key, value] of Object.entries(storedFilters)) {
      // Board scope can never come from a stored document, however it got there.
      if (EXCLUDED_KEY_SET.has(key)) continue;
      if (key === 'where') {
        // A predicate group is not a scalar or a string list; it has its own validation.
        const { where } = sanitizeTicketWhere(value);
        if (where) filters.where = where;
        continue;
      }
      const isScalar = typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number';
      const isStringList = Array.isArray(value) && value.every((item) => typeof item === 'string');
      if (!isScalar && !isStringList) continue;
      (filters as Record<string, unknown>)[key] = value;
    }
    out.filters = filters;
  }
  out.schemaVersion = TICKET_FILTERS_SCHEMA_VERSION;

  return out;
}

function safeJsonParse(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

/**
 * Ids inside a captured filter set that no longer resolve are dropped.
 *
 * JSONB cannot foreign-key-check a `status_id`, so integrity is enforced on
 * *read* instead — the established pattern on this surface, where
 * `resolveInitialBoardTab` already drops a stored board that no longer exists
 * and `buildTicketStatusFilterOptions` already drops a statusId when switching
 * to a board that lacks it. Dropping is strictly better than the alternative: a
 * dead statusId applied verbatim produces an empty list on a board that has
 * tickets, which reads as a bug rather than as stale configuration.
 *
 * Sentinel values ('all', the open-status pseudo-filter) are never ids, so they
 * are passed through untouched by only validating values present in the
 * corresponding known-id set.
 */
export function validateCapturedFilters(
  filters: Partial<ITicketListFilters> | undefined,
  known: {
    statusIds?: readonly string[];
    priorityIds?: readonly string[];
    categoryIds?: readonly string[];
    clientIds?: readonly string[];
    contactIds?: readonly string[];
    userIds?: readonly string[];
    teamIds?: readonly string[];
    tags?: readonly string[];
    /**
     * R9. Category ids the known universe no longer lists because another board's copy of the same
     * standard category stands for them. A stored value is translated through this map before it is
     * validated, so a saved view on a second ITIL board keeps its category filter instead of
     * silently losing it. Built by `standardCategoryFilterOptions`.
     */
    categoryAliases?: Readonly<Record<string, string>>;
    /** Tag definition ids by `where` tag path; an absent universe cannot be validated, so is kept. */
    whereTagIds?: Partial<Record<'tags' | 'contact.tags' | 'client.tags', ReadonlySet<string>>>;
  },
  /** Values that are pseudo-filters rather than ids and must survive validation. */
  sentinels: readonly string[] = [],
): Partial<ITicketListFilters> {
  if (!filters) return {};

  const sentinelSet = new Set(sentinels);
  const out: Partial<ITicketListFilters> = { ...filters };

  const keepScalar = (value: string | undefined, allowed: readonly string[] | undefined) => {
    if (value === undefined) return undefined;
    if (sentinelSet.has(value)) return value;
    // An unknown universe means "cannot validate", which must not mean "drop".
    if (!allowed) return value;
    return allowed.includes(value) ? value : undefined;
  };

  const keepList = (values: string[] | undefined, allowed: readonly string[] | undefined) => {
    if (!values) return undefined;
    if (!allowed) return values;
    const kept = values.filter(value => sentinelSet.has(value) || allowed.includes(value));
    return kept.length > 0 ? kept : undefined;
  };

  const aliasCategory = (value: string) => known.categoryAliases?.[value] ?? value;
  const aliasCategoryList = (values: string[] | undefined) => values?.map(aliasCategory);

  out.statusId = keepScalar(filters.statusId, known.statusIds);
  out.priorityId = keepScalar(filters.priorityId, known.priorityIds);
  out.categoryId = keepScalar(filters.categoryId ? aliasCategory(filters.categoryId) : undefined, known.categoryIds);
  out.clientId = keepScalar(filters.clientId, known.clientIds);
  out.contactId = keepScalar(filters.contactId, known.contactIds);
  out.categoryIds = keepList(aliasCategoryList(filters.categoryIds), known.categoryIds);
  out.excludeCategoryIds = keepList(aliasCategoryList(filters.excludeCategoryIds), known.categoryIds);
  // The "Me" sentinel is not a user id, so it must survive whatever the known-user universe is.
  const assigneeIds = normalizeAssignedToIdList(filters.assignedToIds);
  const knownUserIds = known.userIds;
  if (!knownUserIds) {
    out.assignedToIds = assigneeIds;
  } else {
    const keptAssignees = assigneeIds?.filter(value => value === TICKET_ASSIGNEE_ME || knownUserIds.includes(value));
    out.assignedToIds = keptAssignees && keptAssignees.length > 0 ? keptAssignees : undefined;
  }
  out.assignedTeamIds = keepList(filters.assignedTeamIds, known.teamIds);
  out.tags = keepList(filters.tags, known.tags);
  out.where = filters.where ? sanitizeTicketWhere(filters.where, known.whereTagIds).where : undefined;

  for (const key of Object.keys(out) as (keyof ITicketListFilters)[]) {
    if (out[key] === undefined) {
      delete out[key];
    }
  }
  return out;
}

/**
 * The filter set produced by arriving at a board tab.
 *
 * Arrival is a *replacement*, not a refinement: the board's stored filters
 * replace whatever the previous board's view left behind, because the whole
 * premise is that a board looks like itself when you go there. Merging onto the
 * previous state instead would make a board's appearance depend on where you
 * came from — the exact property the tab strip was supposed to remove.
 *
 * Board scope always comes from `boardSelection` and never from `viewFilters`:
 * capture strips the scope keys, and this strip is the belt to that braces, so
 * even a hand-written document cannot make a board's default view navigate to a
 * different board.
 */
export function buildBoardArrivalFilters(params: {
  /** The list's neutral starting state (status open, priority all, …). */
  baseline: Partial<ITicketListFilters>;
  /** Board scope + status reconciliation from buildBoardSelectionFilterUpdate. */
  boardSelection: Partial<ITicketListFilters>;
  /** The resolved view's filters, already validated-on-read. */
  viewFilters: Partial<ITicketListFilters>;
}): Partial<ITicketListFilters> {
  const { baseline, boardSelection, viewFilters } = params;

  const scopedView: Partial<ITicketListFilters> = { ...viewFilters };
  for (const key of CAPTURE_EXCLUDED_FILTER_KEYS) {
    delete scopedView[key];
  }

  return { ...baseline, ...boardSelection, ...scopedView };
}

/**
 * True when the live view has drifted from what is saved — drives the dot on the
 * `View ▾` control. Compared on the *captured* projection of both sides so the
 * excluded keys (board scope, search) can never make a view look dirty.
 */
export function ticketViewDiffersFromSaved(
  live: TicketViewSettings,
  saved: TicketViewSettings | null | undefined,
): boolean {
  const normalize = (value: TicketViewSettings | null | undefined): string =>
    JSON.stringify(sortKeysDeep(captureTicketViewSettings(value ?? {})));
  return normalize(live) !== normalize(saved);
}

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort()
        .map(key => [key, sortKeysDeep((value as Record<string, unknown>)[key])]),
    );
  }
  return value;
}
