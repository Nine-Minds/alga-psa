import { getListView, listListViews } from '@alga-psa/list-views/actions';
import type { ListViewCollection, ListViewSummary } from '@alga-psa/types';
import { isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';

export async function loadInitialListView<F>(listKey: 'clients' | 'contacts', requestedView?: string) {
  const result = await listListViews(listKey);
  const collection = (isActionMessageError(result) || isActionPermissionError(result)
    ? { views: [], defaultViewId: null, canShare: false }
    : result) as ListViewCollection<F>;
  const viewId = requestedView || collection.defaultViewId;
  let view = collection.views.find((candidate) => candidate.view_id === viewId);
  if (requestedView && !view) {
    const requested = await getListView(requestedView);
    if (!isActionMessageError(requested) && !isActionPermissionError(requested) && requested.list_key === listKey) {
      view = requested as ListViewSummary<F>;
    }
  }

  return { collection, view: view ?? null, invalidView: !!requestedView && !view };
}
