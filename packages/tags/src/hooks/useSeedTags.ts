'use client';

import { useEffect, useRef } from 'react';
import type { ITag, TaggedEntityType } from '@alga-psa/types';
import { seedTagContext, type TagPermissions } from '../context/TagContext';

/**
 * Hand the tag provider what the page's server component already loaded, so the
 * list does not spend two startup server actions (`getAllTags` plus
 * `checkTagPermissions`) on data it arrived with.
 *
 * Offered during render, not from an effect: the first thing to ask for tags is
 * usually a child (a row's TagManager), and child effects run before the
 * page's own. Withdrawn on unmount so the next screen loads its own.
 *
 * A page that passes nothing changes nothing: the provider fetches on first use
 * exactly as before.
 */
export function useSeedTags(
  tags?: ITag[] | null,
  permissions?: Partial<Record<TaggedEntityType, TagPermissions>>,
): void {
  const offeredRef = useRef(false);
  if (!offeredRef.current && (tags || permissions)) {
    offeredRef.current = true;
    seedTagContext({ tags: tags ?? undefined, permissions });
  }

  // Withdrawn on the way out, and never re-offered: the provider takes the tag
  // list once, so that a refetch after a tag edit reaches the server.
  useEffect(() => () => {
    if (offeredRef.current) seedTagContext(null);
  }, []);
}
