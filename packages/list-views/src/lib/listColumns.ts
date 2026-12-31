import type { ListColumn } from '@alga-psa/types';

/** Which columns a list shows and in which order, as `DataTable` takes it. */
export interface ListColumnState {
  columnVisibility: Record<string, boolean>;
  columnOrder: string[];
}

/**
 * Stored or live columns, resolved against the columns the list has now: every column has a
 * visibility, and the order names each shown column once. Unknown ids drop out, `fixed` columns
 * stand at their ends and `required` ones are shown. Without a choice it gives the default columns.
 */
export function normalizeListColumns(
  catalog: readonly ListColumn[],
  { columnVisibility, columnOrder }: Partial<ListColumnState> = {},
): ListColumnState {
  const isShown = ({ id, fixed, required, hiddenByDefault, addedLater }: ListColumn) =>
    Boolean(fixed || required) || (columnVisibility?.[id] ?? !(hiddenByDefault || (addedLater && columnVisibility)));
  const visibility = Object.fromEntries(catalog.map((column) => [column.id, isShown(column)]));
  const remaining = new Set(catalog.filter(({ id, fixed }) => !fixed && visibility[id]).map(({ id }) => id));
  const ordered = (columnOrder ?? []).filter((id) => remaining.delete(id));
  // Stored when the column that names the record could still be hidden, so the order has no place for it.
  const leading = catalog.filter(({ id, required }) => columnOrder && required && columnVisibility?.[id] === false && remaining.delete(id));
  const at = (end: ListColumn['fixed']) => catalog.filter(({ fixed }) => fixed === end).map(({ id }) => id);
  return {
    columnVisibility: visibility,
    columnOrder: [...at('first'), ...leading.map(({ id }) => id), ...ordered, ...remaining, ...at('last')],
  };
}

/** The columns people see in the control: the shown ones in table order, the hidden ones apart. */
export function splitListColumns(catalog: readonly ListColumn[], { columnVisibility, columnOrder }: ListColumnState) {
  const listed = catalog.filter(({ fixed }) => !fixed);
  const isShown = ({ id, required }: ListColumn) => required || columnVisibility[id] !== false;
  const place = ({ id }: ListColumn) => {
    const index = columnOrder.indexOf(id);
    return index === -1 ? columnOrder.length : index;
  };
  return {
    shown: listed.filter(isShown).sort((a, b) => place(a) - place(b)),
    hidden: listed.filter((column) => !isShown(column)),
  };
}

/** A column that comes back keeps its place when the order still names it, else it becomes the last one. */
export function setListColumnShown(
  catalog: readonly ListColumn[],
  state: ListColumnState,
  id: string,
  shown: boolean,
): ListColumnState {
  const columnOrder = [...state.columnOrder];
  if (shown && !columnOrder.includes(id)) {
    const end = columnOrder.findIndex((key) => catalog.some((column) => column.id === key && column.fixed === 'last'));
    columnOrder.splice(end === -1 ? columnOrder.length : end, 0, id);
  }
  return { columnVisibility: { ...state.columnVisibility, [id]: shown }, columnOrder };
}

/** Moves a column to a place among the shown columns that can move. All others keep their place. */
export function moveListColumn(
  catalog: readonly ListColumn[],
  state: ListColumnState,
  id: string,
  to: number,
): ListColumnState {
  const movable = splitListColumns(catalog, state).shown.filter(({ required }) => !required).map((column) => column.id);
  const from = movable.indexOf(id);
  if (from === -1 || to < 0 || to >= movable.length || from === to) return state;
  const moved = [...movable];
  moved.splice(to, 0, ...moved.splice(from, 1));
  const complete = [...state.columnOrder, ...movable.filter((key) => !state.columnOrder.includes(key))];
  let next = 0;
  return { ...state, columnOrder: complete.map((key) => (movable.includes(key) ? moved[next++] : key)) };
}
