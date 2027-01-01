export const COMPANY_VIEW_MODE_SETTING = 'client_list_view_mode';
export const CLIENTS_GRID_PAGE_SIZE_SETTING = 'clients_grid_page_size';
export const CLIENTS_LIST_PAGE_SIZE_SETTING = 'clients_list_page_size';
export const DEFAULT_CLIENTS_GRID_PAGE_SIZE = 12;
export const DEFAULT_CLIENTS_LIST_PAGE_SIZE = 10;

/** Each fills whole rows at 1, 2, 3 and 4 columns. */
export const CLIENTS_GRID_PAGE_SIZES = [12, 24, 36, 48] as const;

/** The nearest size on offer, the larger one on a tie: a stored 9 becomes 12, and 18 and 27 become 24. */
export function toClientsGridPageSize(stored: number): number {
  return CLIENTS_GRID_PAGE_SIZES.reduce<number>(
    (best, size) => (Math.abs(size - stored) <= Math.abs(best - stored) ? size : best),
    CLIENTS_GRID_PAGE_SIZES[0],
  );
}
