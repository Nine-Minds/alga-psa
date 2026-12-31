'use client';

import { useEffect, useState } from 'react';
import type { TaggedEntityType } from '@alga-psa/types';
import type { TagManagerPermissions } from '../components/TagManager';
import { checkTagPermissions } from '../actions';

const READ_ONLY: TagManagerPermissions = {
  canAddExisting: false,
  canCreateNew: false,
  canEditColors: false,
  canEditText: false,
  canDelete: false,
  canDeleteAll: false,
};

/**
 * What the caller may do with the tags of a list, asked once for all its rows. Until `loading` ends
 * the tag cells have no buttons, so a table must not take their widths (`cellsLoading`).
 */
export function useListTagPermissions(
  entityType: TaggedEntityType,
  seed?: Promise<TagManagerPermissions | undefined>,
) {
  const [permissions, setPermissions] = useState(READ_ONLY);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let cancelled = false;
    const request = seed ?? checkTagPermissions(entityType);
    void Promise.resolve(request).then((result) => {
      if (!cancelled && result) setPermissions(result);
    }).catch((error) => console.error('Error loading tag permissions:', error)).finally(() => {
      if (!cancelled) setLoading(false);
    });
    return () => { cancelled = true; };
  }, [entityType, seed]);
  return { permissions, loading };
}
