'use client';

import { useEffect, useState } from 'react';
import { checkCurrentUserPermissions } from '@alga-psa/auth/actions';

/**
 * Whether the viewer may create a contact (`contact:create`). Gates the contact picker's "Add new"
 * affordance; the server action remains the authoritative check. False while the check is loading
 * and when it fails, so the button never flashes in for a user who is not allowed to use it.
 */
export function useContactCreatePermission(): boolean {
  const [canCreate, setCanCreate] = useState(false);

  useEffect(() => {
    let cancelled = false;
    checkCurrentUserPermissions([{ resource: 'contact', action: 'create' }])
      .then((results) => {
        if (cancelled) return;
        setCanCreate(results?.some((r) => r.resource === 'contact' && r.action === 'create' && r.granted) ?? false);
      })
      .catch(() => { if (!cancelled) setCanCreate(false); });
    return () => { cancelled = true; };
  }, []);

  return canCreate;
}
