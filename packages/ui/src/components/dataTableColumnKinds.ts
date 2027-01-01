import type { ColumnDefinition, ColumnKind } from '@alga-psa/types';

export interface ColumnKindSpec {
  /** Narrowest width before a column is hidden, px. */
  min: number;
  /** Widest width the table gives on its own, px. Only a declared or dragged width goes past it. */
  max: number;
  /** Width while the content is not measured, px. */
  base: number;
  /** Shares of the spare width; 0 keeps the column at its content. */
  grow: number;
}

/** What each kind of column may take. The table in docs/ui/design_guidelines.md repeats these. */
export const COLUMN_KINDS: Record<ColumnKind, ColumnKindSpec> = {
  selection: { min: 48, max: 120, base: 48, grow: 0 },
  actions: { min: 56, max: 180, base: 64, grow: 0 },
  name: { min: 220, max: 480, base: 280, grow: 3 },
  longText: { min: 160, max: 400, base: 280, grow: 2 },
  text: { min: 96, max: 240, base: 160, grow: 1 },
  identifier: { min: 88, max: 200, base: 128, grow: 0 },
  person: { min: 120, max: 220, base: 160, grow: 0 },
  status: { min: 80, max: 200, base: 120, grow: 0 },
  date: { min: 96, max: 200, base: 128, grow: 0 },
  number: { min: 72, max: 160, base: 104, grow: 0 },
  tags: { min: 96, max: 280, base: 160, grow: 0 },
  control: { min: 140, max: 320, base: 200, grow: 1 },
};

/** How narrow a name may get when the columns that never hide do not fit on their own (a phone). */
export const NAME_HARD_MIN = 140;

// The only ids that say what a column holds. Other field names do not: `client_id` is a client
// name in one table and the row actions in the next.
const KIND_BY_ID: Record<string, ColumnKind> = {
  selection: 'selection',
  checkbox: 'selection',
  select: 'selection',
  actions: 'actions',
  action: 'actions',
  tags: 'tags',
  title: 'name',
};

/** The declared kind, or a careful guess: a column that says nothing is short text. */
export const resolveColumnKind = (
  column: Pick<ColumnDefinition<any>, 'kind'>,
  columnId: string,
  isRowActions = false
): ColumnKind => column.kind ?? (isRowActions ? 'actions' : KIND_BY_ID[columnId] ?? 'text');
