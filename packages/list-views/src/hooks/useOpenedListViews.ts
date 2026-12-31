'use client';

import { useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { pickListAddress, upgradeListAddress, type ListAddressOptions } from '@alga-psa/ui/lib/listAddress';
import { listViewsAtAddress, type LoadedListViews } from '../lib/listViewAddress';
import { NO_LIST_VIEW } from '../lib/registry';
import { writeViewParam } from './useListViews';

/**
 * How a list on `useListController` opened: its address, and the saved views the page loaded for it.
 * Read once, since the list and the view menu move on from there. Give `views` to `useListViews` as
 * `initial`, with `ownsUrl` and `urlHasExplicitState: hasFilters`.
 */
export function useOpenedListViews<F>(loaded: LoadedListViews<F> | undefined, params: object, options: ListAddressOptions = {}) {
  const searchParams = useSearchParams();
  const [opened] = useState(() => {
    const address = upgradeListAddress(new URLSearchParams(searchParams?.toString()), options);
    return {
      address,
      views: loaded && listViewsAtAddress(loaded, address, params, options),
      hasFilters: pickListAddress(address, params, options) !== '',
    };
  });

  // Opened by a link with filters: once they are cleared, the default must not return in their place.
  const { views } = opened;
  const withoutDefault = Boolean(views?.collection.defaultViewId && !views.view && !views.invalidView);
  useEffect(() => {
    if (withoutDefault) writeViewParam(NO_LIST_VIEW);
  }, [withoutDefault]);

  return opened;
}
