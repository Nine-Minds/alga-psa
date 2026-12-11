'use client';

import { useCallback, useRef, useState } from 'react';
import type { ITag, TaggedEntityType } from '@alga-psa/types';
import { findAllTagsByType, isTagActionError } from '@alga-psa/tags/actions';

/** One lazy catalog shared across the filter and the current list's row editors. */
export function useListTagChoices(entityType: TaggedEntityType) {
  const [tags, setTags] = useState<ITag[] | null>(null);
  const status = useRef<'idle' | 'loading' | 'loaded'>('idle');
  const version = useRef(0);

  const load = useCallback(() => {
    if (status.current !== 'idle') return;
    status.current = 'loading';
    const requestVersion = version.current;

    void findAllTagsByType(entityType).then((result) => {
      if (requestVersion !== version.current) return;
      if (isTagActionError(result)) {
        status.current = 'idle';
        console.error('Failed to load tag choices:', result);
        return;
      }
      setTags(result);
      status.current = 'loaded';
    }).catch((error) => {
      if (requestVersion !== version.current) return;
      status.current = 'idle';
      console.error('Failed to load tag choices:', error);
    });
  }, [entityType]);

  const invalidate = useCallback(() => {
    if (status.current === 'idle') return;
    version.current++;
    status.current = 'idle';
    load();
  }, [load]);

  return { tags, load, invalidate };
}
