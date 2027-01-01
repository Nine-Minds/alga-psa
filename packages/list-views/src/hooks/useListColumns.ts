'use client';

import { useMemo, useState } from 'react';
import type { ListColumnCatalog } from '@alga-psa/types';
import { normalizeListColumns, type ListColumnState } from '../lib/listColumns';

export interface ListColumnsController {
  catalog: ListColumnCatalog;
  /** Spread it into `DataTable` and into the live state of the list view adapter. */
  value: ListColumnState;
  /** `undefined` goes back to the default columns. */
  onChange: (value: Partial<ListColumnState> | undefined) => void;
}

/**
 * The columns of a list, for `ListViewMenu`. `initial` is what the applied view stores, if the
 * list opens with one. The catalog may change while the list is open, for example with a feature flag.
 */
export function useListColumns(catalog: ListColumnCatalog, initial?: Partial<ListColumnState>): ListColumnsController {
  const [choice, onChange] = useState(initial);
  const value = useMemo(() => normalizeListColumns(catalog.columns, choice), [catalog, choice]);
  return { catalog, value, onChange };
}
