'use client';

import { useEffect, useState } from 'react';
import { checkCurrentUserPermission } from '@alga-psa/auth/actions';

/**
 * Whether the current user holds `client:update`, probed the same way
 * `useEntraSyncPermission` and `useClientEquipmentTab` probe their gates.
 * Defaults to `false` while loading and on probe failure so unauthorized
 * users never see client edit controls flash or appear.
 */
export function useClientUpdatePermission(
  initialPermission?: PromiseLike<boolean>
): { canUpdate: boolean; loading: boolean } {
  const [canUpdate, setCanUpdate] = useState(false);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const allowed = await (initialPermission ?? checkCurrentUserPermission('client', 'update'));
        if (!cancelled) setCanUpdate(allowed === true);
      } catch {
        if (!cancelled) setCanUpdate(false);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [initialPermission]);

  return { canUpdate, loading };
}
