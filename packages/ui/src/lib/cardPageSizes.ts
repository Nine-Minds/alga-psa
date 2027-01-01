/** Cards to a page in `CardColumns`. Each fills whole rows at 1, 2, 3 and 4 columns. */
export const CARD_PAGE_SIZES = [12, 24, 36, 48] as const;
export const DEFAULT_CARD_PAGE_SIZE = CARD_PAGE_SIZES[0];

/** The nearest size on offer, the larger one on a tie: a stored 9 becomes 12, and 18 and 27 become 24. */
export function toCardPageSize(stored: number): number {
  return CARD_PAGE_SIZES.reduce<number>(
    (best, size) => (Math.abs(size - stored) <= Math.abs(best - stored) ? size : best),
    DEFAULT_CARD_PAGE_SIZE,
  );
}
