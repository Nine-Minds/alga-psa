import type { ListViewCollection, ListViewSummary } from '@alga-psa/types';
import { pickListAddress, upgradeListAddress, type ListAddressOptions } from '@alga-psa/ui/lib/listAddress';
import { LIST_VIEW_URL_PARAM, NO_LIST_VIEW } from './registry';

/**
 * Saved views of a list on `useListController`. The list writes the address, `?view=` included, and
 * the address holds what differs from the view. `params` and `options` describe the list's own part
 * of the address, as for `readListAddress`.
 */

/**
 * The saved view an address asks for: its id, `null` for none, or `undefined` when the address says
 * nothing at all, as on a first visit. Only then does the personal default apply.
 */
export function addressedListView(address: URLSearchParams, params: object, options?: ListAddressOptions): string | null | undefined {
  const view = address.get(LIST_VIEW_URL_PARAM);
  if (view) return view === NO_LIST_VIEW ? null : view;
  return pickListAddress(upgradeListAddress(address, options ?? {}), params, options) === '' ? undefined : null;
}

export interface LoadedListViews<F> {
  collection: ListViewCollection<F>;
  view: ListViewSummary<F> | null;
  invalidView: boolean;
}

/**
 * The browser's Back button can restore the data of the first load, while another view, or none, was
 * chosen after it. The address counts. Returns `loaded` itself when that is right, and `undefined`
 * for a view it does not have yet: the list then loads it.
 */
export function listViewsAtAddress<F>(
  loaded: LoadedListViews<F>,
  address: URLSearchParams,
  params: object,
  options?: ListAddressOptions,
): LoadedListViews<F> | undefined {
  const { collection, invalidView } = loaded;
  const loadedId = loaded.view?.view_id ?? null;
  const addressed = addressedListView(address, params, options);
  // On a first visit the address says nothing, and only the personal default can be there.
  const viewId = addressed === undefined && loadedId === collection.defaultViewId ? loadedId : addressed ?? null;
  if (viewId === loadedId && !invalidView) return loaded;
  const view = viewId === null ? null : collection.views.find((candidate) => candidate.view_id === viewId);
  if (view === undefined) return invalidView ? loaded : undefined;
  return { ...loaded, view, invalidView: false };
}

/**
 * The parameter that goes into the address with a view, for `list.applyView`. Without a personal
 * default an address that says nothing already means "no view".
 */
export function listViewParam(viewId: string | null, defaultViewId: string | null | undefined): Record<string, string | null> {
  return { [LIST_VIEW_URL_PARAM]: viewId ?? (defaultViewId ? NO_LIST_VIEW : null) };
}

interface SavedState<P> {
  values: P;
  sort?: { by: string; direction: 'asc' | 'desc' };
  pageSize?: number;
}

/** The views for `ListViewMenu`, where a save also tells the list what the view holds now. */
export function keepSavedViewsInAddress<P, V extends {
  saveChanges: () => Promise<boolean>;
  saveAsNew: (...args: never[]) => Promise<boolean>;
}>(listViews: V, list: { query: SavedState<P>; viewSaved: (preset: SavedState<P>) => void }): V {
  const andKeep = <Args extends never[]>(save: (...args: Args) => Promise<boolean>) => async (...args: Args) => {
    const { values, sort, pageSize } = list.query;
    const saved = await save(...args);
    if (saved) list.viewSaved({ values, sort, pageSize });
    return saved;
  };
  return { ...listViews, saveChanges: andKeep(listViews.saveChanges), saveAsNew: andKeep(listViews.saveAsNew) };
}
