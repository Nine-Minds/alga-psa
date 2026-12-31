// Single source of truth for the ticket-list columns.
//
// Historically the column set and its per-key defaults were re-declared in ~6
// places (the visibility union, the loader's two default blocks, the settings
// toggle list and its two default blocks, the print renderer map). They drifted
// — the "Refined List" redesign updated some lists but not others — which is
// what left stale standalone columns showing for existing tenants. This catalog
// collapses all of that into one declaration that each consumer reads a slice
// of, so the lists can no longer disagree.
//
// Declaration order is the EXPORT order. The interactive list iterates the same
// array, skipping folded columns and rendering `title` once — which reproduces
// the on-screen order — so a single ordering serves both surfaces.
//
// This module is plain data (no JSX, not "use server"), so it is safe to import
// from components, server actions, and the column builder alike.

import type { ListColumn, ListColumnCatalog } from '@alga-psa/types';

export type TicketColumnKind =
  // `title`: the hero cell, always shown. It can move, but not be hidden.
  | 'fixed'
  // `ticket_number`/`category` (Title cell) and `contact_group` (Contact cell):
  // folded into another cell, never a standalone on-screen column and not
  // user-toggleable. Still emitted as a flat column by the export path.
  | 'folded'
  // Ordinary optional columns: user-toggleable, shown unless `hiddenByDefault`.
  | 'optional'
  // `tags`: rendered inline under the title on screen, as its own column in
  // export. Toggleable via the dedicated "Show Tags" control.
  | 'tags';

/** `id` is the stable key persisted in display settings and views. */
export interface TicketColumnSpec extends ListColumn {
  /** Field on ITicketListItem the column reads (column dataIndex + export key). */
  dataIndex: string;
  kind: TicketColumnKind;
  /** Only for `optional`/`tags`; folded/fixed are always present. */
  hiddenByDefault: boolean;
  /**
   * Place in the keep order of the list (see `keep` in ColumnDefinition): 1 stays longest when
   * the window is narrow. Columns without a number leave first. Only the default arrangement
   * uses it; an order chosen by a person decides for itself.
   */
  keep?: number;
}

export const TICKET_COLUMNS = [
  { id: 'ticket_number', dataIndex: 'ticket_number',    kind: 'folded',   hiddenByDefault: true,  labelKey: 'fields.ticketNumber', label: 'Ticket number' },
  { id: 'title',         dataIndex: 'title',            kind: 'fixed',    hiddenByDefault: false, labelKey: 'fields.title',        label: 'Title', required: true },
  { id: 'status',        dataIndex: 'status_name',      kind: 'optional', hiddenByDefault: false, labelKey: 'fields.status',       label: 'Status', keep: 1 },
  { id: 'priority',      dataIndex: 'priority_name',    kind: 'optional', hiddenByDefault: false, labelKey: 'fields.priority',     label: 'Priority', keep: 5 },
  { id: 'board',         dataIndex: 'board_name',       kind: 'optional', hiddenByDefault: false, labelKey: 'fields.board',        label: 'Board', keep: 7 },
  { id: 'category',      dataIndex: 'category_name',    kind: 'folded',   hiddenByDefault: true,  labelKey: 'fields.category',     label: 'Category' },
  { id: 'client',        dataIndex: 'client_name',      kind: 'optional', hiddenByDefault: false, labelKey: 'fields.client',       label: 'Client', keep: 2 },
  { id: 'contact',       dataIndex: 'contact_name',     kind: 'optional', hiddenByDefault: false, labelKey: 'fields.contact',      label: 'Contact', keep: 6 },
  // OQ2: available in the column picker, off by default — the list already shows the client, and
  // most tenants are single-site.
  { id: 'location',      dataIndex: 'ticket_location_name', kind: 'optional', hiddenByDefault: true,  labelKey: 'fields.location',   label: 'Location' },
  { id: 'contact_group', dataIndex: 'contact_group_name', kind: 'folded',   hiddenByDefault: true,  labelKey: 'fields.contactGroup', label: 'Contact group' },
  { id: 'assigned_to',   dataIndex: 'assigned_to_name', kind: 'optional', hiddenByDefault: false, labelKey: 'fields.assignedTo',   label: 'Assigned to', keep: 3 },
  { id: 'due_date',      dataIndex: 'due_date',         kind: 'optional', hiddenByDefault: false, labelKey: 'fields.dueDate',      label: 'Due date', keep: 4 },
  { id: 'created',       dataIndex: 'entered_at',       kind: 'optional', hiddenByDefault: true,  labelKey: 'fields.created',      label: 'Created' },
  { id: 'created_by',    dataIndex: 'entered_by_name',  kind: 'optional', hiddenByDefault: true,  labelKey: 'fields.createdBy',    label: 'Created by' },
  { id: 'last_activity', dataIndex: 'latest_activity_at', kind: 'optional', hiddenByDefault: true,  labelKey: 'fields.lastActivity', label: 'Last activity' },
  { id: 'tags',          dataIndex: 'tags',             kind: 'tags',     hiddenByDefault: false, labelKey: 'fields.tags',         label: 'Tags' },
] as const satisfies readonly TicketColumnSpec[];

/** Union of every column key, derived from the catalog so it can't drift. */
export type TicketListColumnKey = (typeof TICKET_COLUMNS)[number]['id'];

/** Columns the user can toggle in display settings (excludes fixed/folded/tags). */
export const TOGGLEABLE_TICKET_COLUMNS = TICKET_COLUMNS.filter((c) => c.kind === 'optional');

/** The columns people arrange in `ListViewMenu`. Folded columns and tags have no place of their own. */
export const TICKET_LIST_COLUMNS: ListColumnCatalog = {
  namespace: 'features/tickets',
  columns: TICKET_COLUMNS.filter(({ kind }) => kind === 'fixed' || kind === 'optional'),
};

/**
 * Resolve a stored (sparse) visibility map into a full one, applying catalog
 * defaults per key. Shared by the loader and the column builder so the default
 * set is defined exactly once.
 */
export function resolveTicketColumnVisibility(
  stored?: Partial<Record<TicketListColumnKey, boolean>>,
): Record<TicketListColumnKey, boolean> {
  const out = {} as Record<TicketListColumnKey, boolean>;
  for (const col of TICKET_COLUMNS) {
    out[col.id] = stored?.[col.id] ?? !col.hiddenByDefault;
  }
  return out;
}

const TICKET_COLUMN_KEYS: readonly string[] = TICKET_COLUMNS.map((c) => c.id);

const TICKET_COLUMN_KEEP = new Map<string, number | undefined>(
  (TICKET_COLUMNS as readonly TicketColumnSpec[]).map((c) => [c.id, c.keep]),
);

/** The catalog when boards began to store a column order. Don't extend it for new columns. */
const FIRST_STORED_ORDER_KEYS: ReadonlySet<string> = new Set([
  'ticket_number', 'title', 'status', 'priority', 'board', 'category', 'client', 'assigned_to',
  'due_date', 'created', 'created_by', 'tags',
]);

/**
 * Whether a person moved a column in the view menu. Saving a view stores the complete order, moved
 * or not, and `resolveTicketColumnOrder` puts columns the catalog gained later behind `tags`. The
 * menu can't drag `tags`, so a later column behind it was put there by us, not by a person.
 */
function isTicketColumnOrderArranged(columnOrder?: readonly string[] | null): boolean {
  const order = resolveTicketColumnOrder(columnOrder);
  const tagsIndex = order.indexOf('tags');
  const placed = order.filter((key, index) => index < tagsIndex || FIRST_STORED_ORDER_KEYS.has(key));
  const movable = TICKET_LIST_COLUMNS.columns.map((c) => c.id);
  const inCatalogOrder = movable.filter((key) => (placed as string[]).includes(key));
  return placed.filter((key) => movable.includes(key)).some((key, index) => key !== inCatalogOrder[index]);
}

/**
 * `keep` marks for the interactive list. The title is never hidden. The other columns follow the
 * catalog's keep order, unless a person arranged them: then their order decides, and unnumbered
 * columns leave from the right.
 */
export function ticketColumnKeep(
  key: string,
  columnOrder?: readonly string[] | null,
): 'always' | number | undefined {
  if (key === 'title') return 'always';
  return isTicketColumnOrderArranged(columnOrder) ? undefined : TICKET_COLUMN_KEEP.get(key);
}

/**
 * Resolve a stored (sparse, possibly stale) column order into a complete one:
 * stored keys first in stored order, filtered to keys the catalog still knows,
 * then every remaining catalog key in catalog order.
 *
 * Both halves matter. Filtering the stored half means a column deleted from
 * TICKET_COLUMNS does not survive in a saved board view as a key nothing can
 * render. Appending the remainder means a column *added* to TICKET_COLUMNS after
 * a board saved its view still appears — it does not silently vanish for that
 * board because it happened not to be in an array written before it existed.
 * A stored order is therefore a preference about the columns it names, never an
 * exhaustive declaration of the column set. An order that does not name the title
 * has no place for it, so the title stays first.
 */
export function resolveTicketColumnOrder(
  stored?: readonly string[] | null,
): TicketListColumnKey[] {
  const seen = new Set<string>();
  const ordered: TicketListColumnKey[] = [];

  const named = stored?.length && !stored.includes('title') ? ['title', ...stored] : stored ?? [];
  for (const key of named) {
    if (!TICKET_COLUMN_KEYS.includes(key) || seen.has(key)) continue;
    seen.add(key);
    ordered.push(key as TicketListColumnKey);
  }
  for (const col of TICKET_COLUMNS) {
    if (seen.has(col.id)) continue;
    seen.add(col.id);
    ordered.push(col.id);
  }
  return ordered;
}
