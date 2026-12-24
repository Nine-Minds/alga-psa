'use client';

import { useEffect, useState } from 'react';
import type { TaggedEntityType } from '@alga-psa/types';
import type { TagManagerPermissions } from '@alga-psa/tags/components';
import { checkTagPermissions } from '@alga-psa/tags/actions';

const READ_ONLY: TagManagerPermissions = {
  canAddExisting: false,
  canCreateNew: false,
  canEditColors: false,
  canEditText: false,
  canDelete: false,
  canDeleteAll: false,
};

export function useListTagPermissions(
  entityType: TaggedEntityType,
  seed?: Promise<TagManagerPermissions | undefined>,
) {
  const [permissions, setPermissions] = useState(READ_ONLY);
  useEffect(() => {
    let cancelled = false;
    const request = seed ?? checkTagPermissions(entityType);
    void Promise.resolve(request).then((result) => {
      if (!cancelled && result) setPermissions(result);
    }).catch((error) => console.error('Error loading tag permissions:', error));
    return () => { cancelled = true; };
  }, [entityType, seed]);
  return permissions;
}
