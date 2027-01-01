'use client';

import { useEffect, useState } from 'react';
import { checkCurrentUserPermission } from '@alga-psa/auth/actions';

/**
 * Whether the current user holds `billing:update`, which changing a client's billing settings needs.
 * `false` while loading and on probe failure, like `useClientUpdatePermission`, so edit controls never
 * flash for a user who lacks it. The server enforces the same permission on every write.
 */
export function useClientBillingUpdatePermission(): { canUpdate: boolean } {
  const [canUpdate, setCanUpdate] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const allowed = await checkCurrentUserPermission('billing', 'update');
        if (!cancelled) setCanUpdate(allowed === true);
      } catch {
        if (!cancelled) setCanUpdate(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  return { canUpdate };
}
