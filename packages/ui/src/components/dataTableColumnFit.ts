import type { ColumnDefinition, ColumnKind } from '@alga-psa/types';
import { COLUMN_KINDS, NAME_HARD_MIN, resolveColumnKind } from './dataTableColumnKinds';

// Fallback design width used to resolve percent widths before the container has been measured.
export const COLUMN_SIZE_BASE_WIDTH = 1800;
// Subtracted from the measured container width when resolving percent widths so rounding and
// min-size clamping of narrow columns can't push a 100%-sum table a few pixels past the
// container (which would needlessly hide its last column). The columns that grow take it back.
const CONTAINER_GUTTER = 12;
const SELECTION_COLUMN_IDS = new Set(['selection', 'checkbox', 'select']);

export const getColumnId = (column: Pick<ColumnDefinition<any>, 'id' | 'dataIndex'>): string => (
  column.id ?? (Array.isArray(column.dataIndex) ? column.dataIndex.join('_') : column.dataIndex)
);

/**
 * Give every column a distinct id. DataTable keys columns (cells, sizing, sorting, visibility)
 * by id, so two columns sharing one would otherwise render the first column's cell twice.
 * Later duplicates get `<id>__2`, `<id>__3`, …; returns the input array when nothing collides.
 */
export const withUniqueColumnIds = <T,>(columns: ColumnDefinition<T>[]): ColumnDefinition<T>[] => {
  const seen = new Map<string, number>();
  let changed = false;
  const result = columns.map((column) => {
    const baseId = getColumnId(column);
    const count = (seen.get(baseId) ?? 0) + 1;
    seen.set(baseId, count);
    if (count === 1) return column;
    changed = true;
    let candidate = `${baseId}__${count}`;
    while (seen.has(candidate)) candidate = `${candidate}_`;
    seen.set(candidate, 1);
    return { ...column, id: candidate };
  });
  return changed ? result : columns;
};

// Percent widths are resolved against the measured container width (percentBase) so a table
// whose columns sum to 100% always fits its container. percentScale normalizes declared
// percentages when they add up to more than 100%.
export interface ColumnLayoutContext {
  percentBase: number;
  percentScale: number;
}

export const DEFAULT_COLUMN_LAYOUT: ColumnLayoutContext = {
  percentBase: COLUMN_SIZE_BASE_WIDTH,
  percentScale: 1,
};

export const getPercentWidth = (width: string | undefined): number | undefined => {
  if (!width) return undefined;

  const trimmed = width.trim();
  if (!trimmed.endsWith('%')) return undefined;

  const percent = Number.parseFloat(trimmed);
  return Number.isFinite(percent) ? percent : undefined;
};

export const getPercentScale = (columns: ColumnDefinition<any>[]): number => {
  const totalPercent = columns.reduce((sum, col) => sum + (getPercentWidth(col.width) ?? 0), 0);
  return totalPercent > 100 ? 100 / totalPercent : 1;
};

export const getColumnLayout = (
  columns: ColumnDefinition<any>[],
  containerWidth: number
): ColumnLayoutContext => ({
  percentBase: containerWidth ? Math.max(containerWidth - CONTAINER_GUTTER, 0) : COLUMN_SIZE_BASE_WIDTH,
  percentScale: getPercentScale(columns),
});

export const parseColumnWidth = (
  width: string | undefined,
  layout: ColumnLayoutContext
): number | undefined => {
  if (!width) return undefined;

  const trimmed = width.trim();
  if (trimmed.endsWith('px')) {
    const px = Number.parseFloat(trimmed);
    return Number.isFinite(px) ? Math.round(px) : undefined;
  }

  const percent = getPercentWidth(trimmed);
  if (percent !== undefined) {
    // Floor so a set of percentages summing to 100% never overshoots the container by rounding.
    return Math.floor(((percent * layout.percentScale) / 100) * layout.percentBase);
  }

  // A `rem` width used to fall through to the bare-number branch, so '18rem'
  // silently became 18 pixels and the column collapsed to its minimum — a
  // plausible input producing a wrong answer with no error.
  if (trimmed.endsWith('rem')) {
    const rem = Number.parseFloat(trimmed);
    return Number.isFinite(rem) ? Math.round(rem * 16) : undefined;
  }

  const numeric = Number.parseFloat(trimmed);
  return Number.isFinite(numeric) ? Math.round(numeric) : undefined;
};

const clampSize = (size: number, minSize: number, maxSize: number): number => (
  Math.min(Math.max(size, minSize), maxSize)
);

// Absolute floor for a declared `minWidth` or a dragged width, so neither can collapse a column.
export const MIN_COLUMN_WIDTH = 40;

// Only px/rem are honored for `minWidth`; a percent (or bare number) is ignored because a
// minimum has to be a fixed size that doesn't depend on the container.
const parseMinWidth = (
  minWidth: string | undefined,
  layout: ColumnLayoutContext
): number | undefined => {
  if (!minWidth) return undefined;
  const trimmed = minWidth.trim();
  if (!trimmed.endsWith('px') && !trimmed.endsWith('rem')) return undefined;
  const parsed = parseColumnWidth(trimmed, layout);
  return parsed === undefined ? undefined : Math.max(parsed, MIN_COLUMN_WIDTH);
};

// How far a percent width may go. A percent is a share of the table, so it can pass the kind's
// maximum; a checkbox, row actions or tags have no use for a share that large.
const PERCENT_MAX: Partial<Record<ColumnKind, number>> = { selection: 56, actions: 180, tags: 180, name: 720 };
const DEFAULT_PERCENT_MAX = 520;
// Floors of a px or rem width that declares no minWidth.
const FIXED_FLOOR: Partial<Record<ColumnKind, number>> = { selection: 44, actions: 56, name: NAME_HARD_MIN };
const DEFAULT_FIXED_FLOOR = 96;

const hasFixedWidth = (column: ColumnDefinition<any>): boolean => (
  !!column.width && getPercentWidth(column.width) === undefined
);

/**
 * The width a column asks for and the limits it keeps, before the table shares its room.
 * `measured` is the width its header and rows need, when known.
 */
export const getColumnSizeConfig = (
  column: ColumnDefinition<any>,
  layout: ColumnLayoutContext = DEFAULT_COLUMN_LAYOUT,
  { kind = resolveColumnKind(column, getColumnId(column)), measured }: { kind?: ColumnKind; measured?: number } = {}
): { size: number; minSize: number; maxSize: number } => {
  const spec = COLUMN_KINDS[kind];
  const declaredMin = parseMinWidth(column.minWidth, layout);
  const parsedWidth = parseColumnWidth(column.width, layout);

  if (parsedWidth === undefined) {
    // A field fills its cell, so its own width says nothing about the room it needs.
    const wanted = kind === 'control' || !measured ? spec.base : measured;
    const minSize = declaredMin ?? spec.min;
    const maxSize = Math.max(spec.max, minSize);
    return { size: clampSize(wanted, minSize, maxSize), minSize, maxSize };
  }

  if (hasFixedWidth(column)) {
    const floor = declaredMin ?? FIXED_FLOOR[kind] ?? DEFAULT_FIXED_FLOOR;
    const size = Math.max(parsedWidth, floor);
    return { size, minSize: floor, maxSize: size };
  }

  // A percent width expresses a proportion, not a hard size: never let it squeeze a column
  // below the natural width it would get with no width at all. Row actions also count their
  // buttons, which cannot be cut with an ellipsis.
  const minSize = declaredMin ?? spec.min;
  const maxSize = Math.max(PERCENT_MAX[kind] ?? DEFAULT_PERCENT_MAX, minSize);
  const natural = kind === 'actions' ? Math.max(spec.base, measured ?? 0) : spec.base;
  return { size: clampSize(Math.max(parsedWidth, natural), minSize, maxSize), minSize, maxSize };
};

const ACTIONS_COLUMN_IDS = new Set(['actions', 'action']);
const ACTIONS_COLUMN_TITLES = ['Actions', 'Action'];

const isSelectionColumn = (column: ColumnDefinition<any>): boolean => SELECTION_COLUMN_IDS.has(getColumnId(column));

/**
 * A last column that holds the row actions. Detected by id, with the title as a fallback;
 * titles are localized, so callers pass the current language's word in `actionTitles`.
 */
export const isTrailingActionsColumn = (
  index: number,
  columns: ColumnDefinition<any>[],
  actionTitles: string[] = []
): boolean => {
  if (index !== columns.length - 1) return false;
  const column = columns[index];
  return ACTIONS_COLUMN_IDS.has(getColumnId(column)) || (
    column.render !== undefined &&
    typeof column.title === 'string' &&
    (ACTIONS_COLUMN_TITLES.includes(column.title) || actionTitles.includes(column.title))
  );
};

/**
 * Whether a column stays on screen at every width. `keep` decides; without it the defaults
 * are the selection column, the trailing actions column and the first data column.
 */
export const isNeverHidden = (
  index: number,
  columns: ColumnDefinition<any>[],
  actionTitles: string[] = []
): boolean => {
  const { keep } = columns[index];
  if (keep !== undefined) return keep === 'always';
  if (isSelectionColumn(columns[index]) || isTrailingActionsColumn(index, columns, actionTitles)) return true;
  return index === columns.findIndex((column, i) => (
    !isSelectionColumn(column) && !isTrailingActionsColumn(i, columns, actionTitles)
  ));
};

/** The kind of every column, in order. Row actions are also recognised by a localized title. */
export const getColumnKinds = (columns: ColumnDefinition<any>[], actionTitles: string[] = []): ColumnKind[] => (
  columns.map((column, index) => (
    resolveColumnKind(column, getColumnId(column), isTrailingActionsColumn(index, columns, actionTitles))
  ))
);

export interface ColumnFitOptions {
  /** The word for "Actions" in the current language. */
  actionTitles?: string[];
  /** Width each column needs for its header and rows, by column id. Missing or 0: not measured. */
  measured?: Record<string, number>;
  /** Widths a person dragged, by column id. They win over everything else. */
  remembered?: Record<string, number>;
  /** Width the card keeps for its toolbar and paging row; the table is never narrower. */
  floor?: number;
  /** Show the columns that do not fit too, at the width they ask for; the table then scrolls. */
  showAll?: boolean;
}

export interface ColumnFitResult {
  /** Ids of the visible columns, in the original column order. */
  visibleColumnIds: string[];
  /** Width of every visible column. */
  widths: Record<string, number>;
  /** What the visible columns need together, before a wider card gives them the rest of its room. */
  neededWidth: number;
  /** The widths among them that are narrower than asked for because space is short. */
  sizeOverrides: Record<string, number>;
  /** How many columns do not fit. */
  hiddenCount: number;
}

interface FitEntry {
  id: string;
  /** Preferred width. */
  size: number;
  /** Width it is counted at while columns are admitted; below `size` only when it can shrink. */
  minSize: number;
  /** Narrowest width it still shows at in the room left over by the others. */
  leftoverMin: number;
  /** Narrowest width when the never-hidden columns do not fit on their own. */
  hardMin: number;
  maxSize: number;
  /** Width its header and rows need, when known. */
  content?: number;
  grow: number;
  neverHidden: boolean;
  rank: number;
}

const toFitEntry = (
  column: ColumnDefinition<any>,
  kind: ColumnKind,
  isLast: boolean,
  neverHidden: boolean,
  layout: ColumnLayoutContext,
  { measured, remembered }: ColumnFitOptions
): FitEntry => {
  const id = getColumnId(column);
  const common = { id, neverHidden, rank: typeof column.keep === 'number' ? column.keep : Number.POSITIVE_INFINITY };

  const dragged = remembered?.[id];
  if (dragged) {
    // Rounded up: a dragged width can be a fraction, and the total must not pass the container.
    const size = Math.max(Math.ceil(dragged), MIN_COLUMN_WIDTH);
    return { ...common, size, minSize: size, leftoverMin: size, hardMin: size, maxSize: size, grow: 0 };
  }

  const { size, minSize, maxSize } = getColumnSizeConfig(column, layout, { kind, measured: measured?.[id] });
  const fixed = hasFixedWidth(column);
  const grow = fixed ? 0 : COLUMN_KINDS[kind].grow;
  let hardMin = minSize;
  if (!column.minWidth) {
    // A narrower cell would cut buttons off. A fixed width on the last column is their room too.
    if ((neverHidden && isLast && fixed) || (!fixed && (kind === 'actions' || kind === 'selection'))) hardMin = size;
    else if (kind === 'name') hardMin = Math.min(NAME_HARD_MIN, size);
  }
  return {
    ...common,
    size,
    content: kind === 'control' ? undefined : measured?.[id],
    minSize: grow > 0 || column.minWidth ? minSize : size,
    leftoverMin: column.width ? minSize : size,
    hardMin,
    maxSize,
    grow,
  };
};

/** Take `deficit` px off the columns, in proportion to what each can give. */
const shrink = (entries: FitEntry[], deficit: number, widths: Record<string, number>): void => {
  const shrinkables = entries.filter(entry => entry.minSize < entry.size);
  const slacks = shrinkables.map(entry => entry.size - entry.minSize);
  const totalSlack = slacks.reduce((sum, slack) => sum + slack, 0);
  if (totalSlack === 0) return;
  const cuts = slacks.map(slack => Math.min(slack, Math.floor((deficit * slack) / totalSlack)));
  // The rounding remainder goes to the last column, spilling backwards only if that column
  // would drop below its minimum.
  let remainder = deficit - cuts.reduce((sum, cut) => sum + cut, 0);
  for (let i = shrinkables.length - 1; i >= 0 && remainder > 0; i--) {
    const extra = Math.min(remainder, slacks[i] - cuts[i]);
    cuts[i] += extra;
    remainder -= extra;
  }
  shrinkables.forEach((entry, i) => { widths[entry.id] -= cuts[i]; });
};

/**
 * Give `spare` px to the columns that grow, by weight. What a column at its maximum cannot take
 * goes round again to the others. Returns what is left when all are at their maximum.
 */
const grow = (
  entries: Pick<FitEntry, 'id' | 'grow' | 'maxSize'>[],
  spare: number,
  widths: Record<string, number>
): number => {
  let growers = entries.filter(entry => entry.grow > 0 && widths[entry.id] < entry.maxSize);
  let rest = spare;
  while (rest > 0 && growers.length > 0) {
    const amount = rest;
    const totalWeight = growers.reduce((sum, entry) => sum + entry.grow, 0);
    for (const entry of growers) {
      const part = Math.min(Math.floor((amount * entry.grow) / totalWeight), entry.maxSize - widths[entry.id]);
      widths[entry.id] += part;
      rest -= part;
    }
    if (rest === amount) {
      // Too little left to divide: the last column takes it.
      const last = growers[growers.length - 1];
      const part = Math.min(rest, last.maxSize - widths[last.id]);
      widths[last.id] += part;
      rest -= part;
    }
    growers = growers.filter(entry => widths[entry.id] < entry.maxSize);
  }
  return rest;
};

/**
 * Give `spare` px to the columns whose content is cut, past the maximum of their kind if need be.
 * Those that take no spare room come first, because they need little; then text, by weight.
 */
const uncut = (entries: FitEntry[], spare: number, widths: Record<string, number>): number => {
  const cut = entries.flatMap(entry => (
    entry.content && entry.content > widths[entry.id] ? { ...entry, maxSize: entry.content } : []
  ));
  const rest = grow(cut.filter(entry => entry.grow === 0).map(entry => ({ ...entry, grow: 1 })), spare, widths);
  return grow(cut, rest, widths);
};

const sumWidths = (widths: Record<string, number>): number => (
  Object.values(widths).reduce((sum, width) => sum + width, 0)
);

// Decides which columns fit a container of the given width and how wide each one is.
//
// The width a column asks for: the one a person dragged, else a declared px or rem width, else
// its measured content inside the limits of its kind. A percent width says nothing about the room a
// column needs. It is a proportion, and it counts only when the columns do not all fit at their
// content (each then asks for its share of the container) and in a card that is wider than its table.
//
// Never-hidden columns come first, then the others in their keep order: numbered columns from 1
// up, then unnumbered ones from left to right, until the next one would overflow. A column that
// can shrink (its kind grows, or it declares a `minWidth`) counts at its minimum, so text
// narrows before any column is hidden.
//
// The one exception is a container too narrow for the never-hidden columns alone. They shrink
// to their minimum sizes, and if that is still too wide the table scrolls rather than hide one.
//
// Then the room is shared among the visible columns. Missing room comes out of the columns that
// can shrink, by slack. Spare room goes first to the columns whose content is cut, whatever their
// kind or declared width, so no text is cut beside spare room. What then remains goes only to the
// columns whose kind grows, by weight and up to their maximum. The table ends there and its card
// with it. Only a card that is wider for its toolbar or paging row (`floor`)
// has more to give: its columns share that too, past their maximum, so no blank band is left.
//
// Integers only: the same input always gives the same widths.
export const computeColumnFit = (
  columns: ColumnDefinition<any>[],
  containerWidth: number,
  layout: ColumnLayoutContext,
  options: ColumnFitOptions = {}
): ColumnFitResult => {
  const kinds = getColumnKinds(columns, options.actionTitles);
  const percents = columns.map(column => getPercentWidth(column.width));
  const toEntries = (withPercents: boolean) => columns.map((column, index) => toFitEntry(
    withPercents || percents[index] === undefined ? column : { ...column, width: undefined },
    kinds[index],
    index === columns.length - 1,
    isNeverHidden(index, columns, options.actionTitles),
    layout,
    options
  ));
  const byContent = toEntries(false);
  const fitsByContent = byContent.reduce((sum, entry) => sum + entry.size, 0) <= containerWidth;
  const entries = fitsByContent ? byContent : toEntries(true);

  let admitted = entries.filter(entry => entry.neverHidden);
  let usedWidth = admitted.reduce((sum, entry) => sum + entry.minSize, 0);
  const sizeOverrides: Record<string, number> = {};

  if (admitted.length > 0 && usedWidth > containerWidth) {
    admitted = admitted.map(entry => ({ ...entry, minSize: Math.min(entry.hardMin, entry.size) }));
  } else {
    // Greedily include the others until the next one would overflow. Array sort is stable, so
    // columns of equal rank keep their position order.
    const others = entries
      .filter(entry => !entry.neverHidden)
      .sort((a, b) => (a.rank === b.rank ? 0 : a.rank - b.rank));
    for (const entry of others) {
      if (admitted.length > 0 && usedWidth + entry.minSize > containerWidth) {
        // A declared width that doesn't fit may still fit above its own minimum: show the
        // column in the remaining space instead of hiding it.
        const remaining = containerWidth - usedWidth;
        if (remaining >= entry.leftoverMin) {
          sizeOverrides[entry.id] = remaining;
          admitted.push({ ...entry, size: remaining, minSize: remaining, grow: 0 });
        }
        break;
      }
      usedWidth += entry.minSize;
      admitted.push(entry);
    }
  }

  const hiddenCount = columns.length - admitted.length;
  if (options.showAll && hiddenCount > 0) {
    return {
      visibleColumnIds: entries.map(entry => entry.id),
      widths: Object.fromEntries(entries.map(entry => [entry.id, entry.size])),
      neededWidth: entries.reduce((sum, entry) => sum + entry.size, 0),
      sizeOverrides: {},
      hiddenCount,
    };
  }

  // Back to the column order, so the remainders below land on the rightmost column.
  const byId = new Map(admitted.map(entry => [entry.id, entry]));
  const visible = entries.flatMap(entry => byId.get(entry.id) ?? []);
  const widths: Record<string, number> = Object.fromEntries(visible.map(entry => [entry.id, entry.size]));
  const spare = containerWidth - visible.reduce((sum, entry) => sum + entry.size, 0);
  if (spare < 0) {
    shrink(visible, -spare, widths);
    visible.forEach((entry) => {
      if (widths[entry.id] < entry.size) sizeOverrides[entry.id] = widths[entry.id];
    });
  } else {
    grow(visible, uncut(visible, spare, widths), widths);
  }

  const neededWidth = sumWidths(widths);
  const extra = Math.min(options.floor ?? 0, containerWidth) - neededWidth;
  if (extra > 0) {
    const free = visible.filter(entry => !options.remembered?.[entry.id]);
    const indexOf = (entry: FitEntry) => entries.findIndex(({ id }) => id === entry.id);
    const isData = (entry: FitEntry) => !['selection', 'actions'].includes(kinds[indexOf(entry)]);
    const proportional = free.filter(isData).flatMap((entry) => {
      const percent = percents[indexOf(entry)];
      return percent ? [{ ...entry, grow: percent }] : [];
    });
    const growing = free.filter(entry => entry.grow > 0);
    // By declared percent, else by the shares of the kinds. When no column grows, the one that names
    // the row takes it: the first that holds data.
    const takers = [proportional, growing].find(group => group.length > 0)
      ?? [{ ...(free.find(isData) ?? visible.find(isData) ?? visible[visible.length - 1]), grow: 1 }];
    grow(takers.map(entry => ({ ...entry, maxSize: Number.POSITIVE_INFINITY })), extra, widths);
  }

  return { visibleColumnIds: visible.map(entry => entry.id), widths, neededWidth, sizeOverrides, hiddenCount };
};
