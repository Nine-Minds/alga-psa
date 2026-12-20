'use client';

import { useEffect, useState } from 'react';
import { checkCurrentUserPermission } from '@alga-psa/auth/actions';

/**
 * Whether the current user holds `client:update`, probed the same way
 * `useEntraSyncPermission` and `useClientEquipmentTab` probe their gates.
 * Defaults to `false` while loading and on probe failure so unauthorized
 * users never see client edit controls flash or appear.
 */
function isPromiseLike<T>(value: unknown): value is PromiseLike<T> {
  return typeof value === 'object' && value !== null && typeof (value as PromiseLike<unknown>).then === 'function';
}

export function useClientUpdatePermission(
  initialPermission?: boolean | PromiseLike<boolean | undefined>
): { canUpdate: boolean; loading: boolean } {
  const hasResolved = typeof initialPermission === 'boolean';
  const [canUpdate, setCanUpdate] = useState(hasResolved ? initialPermission === true : false);
  const [loading, setLoading] = useState(!hasResolved);

  useEffect(() => {
    if (typeof initialPermission === 'boolean') {
      setCanUpdate(initialPermission);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    (async () => {
      try {
        let resolved: boolean | undefined;
        if (isPromiseLike<boolean | undefined>(initialPermission)) {
          resolved = await Promise.resolve(initialPermission).catch(() => undefined);
        }
        const allowed = typeof resolved === 'boolean'
          ? resolved
          : await checkCurrentUserPermission('client', 'update');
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
