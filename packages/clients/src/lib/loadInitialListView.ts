import { getListView, listListViews } from '@alga-psa/list-views/actions';
import type { ListViewCollection, ListViewSummary } from '@alga-psa/types';
import { isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';

// A view id as the app mints it. Only this exact shape is trusted to mean "not in the collection => not visible".
const CANONICAL_VIEW_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** `useDefault` is false when the address already says what the list shows: a personal default must not override a link. */
export async function loadInitialListView<F>(listKey: 'clients' | 'contacts', requestedView?: string, useDefault = true) {
  const result = await listListViews(listKey);
  const listed = !(isActionMessageError(result) || isActionPermissionError(result));
  const collection = (isActionMessageError(result) || isActionPermissionError(result)
    ? { views: [], defaultViewId: null, canShare: false }
    : result) as ListViewCollection<F>;
  const viewId = requestedView || (useDefault ? collection.defaultViewId : null);
  let view = collection.views.find((candidate) => candidate.view_id === viewId);
  // The collection already holds every view this caller may see for this list (the same tenant, list-read and
  // shared-or-owned rules getListView applies), so a canonical id missing from a successful collection is
  // not visible and needs no second lookup. Errors and other id shapes keep the lookup.
  const knownAbsent = listed && !!requestedView && CANONICAL_VIEW_ID.test(requestedView);
  if (requestedView && !view && !knownAbsent) {
    const requested = await getListView(requestedView);
    if (!isActionMessageError(requested) && !isActionPermissionError(requested) && requested.list_key === listKey) {
      view = requested as ListViewSummary<F>;
    }
  }

  return { collection, view: view ?? null, invalidView: !!requestedView && !view };
}
