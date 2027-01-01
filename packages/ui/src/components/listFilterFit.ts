/** The width the search field is given when a toolbar decides where its filters stand. */
export const LIST_SEARCH_WIDTH = 260;
/** How far the search field shrinks before filters that already stand in the row have to leave it. */
export const LIST_SEARCH_MIN_WIDTH = 180;

interface ListFilterRowParts {
  searchWidth: number;
  gap: number;
  /** Widths of everything in the row except search; 0 for a part that is not there. */
  parts: readonly number[];
}

/** What a toolbar needs to hold search, every filter and its other controls on one line. */
export function listFiltersWidth({ searchWidth, gap, parts }: ListFilterRowParts): number {
  return parts.reduce((sum, width) => (width > 0 ? sum + gap + width : sum), searchWidth);
}

/**
 * Whether search, every filter and the other controls of a toolbar fit on one line. The filters go
 * together: either all of them stand in the row, or all of them go behind the Filters button, so no
 * filter is singled out as the important one.
 */
export function listFiltersFit({ rowWidth, ...row }: ListFilterRowParts & { rowWidth: number }): boolean {
  return listFiltersWidth(row) <= rowWidth;
}
