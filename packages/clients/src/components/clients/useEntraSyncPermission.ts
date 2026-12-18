'use client';

import { useEffect, useState } from 'react';
import { canManageEntraSync } from '../../actions/entraClientSyncActions';

/**
 * Whether this user may start an Entra sync, probed the same way the equipment
 * tab probes inventory:read. Any probe failure resolves to "no": showing a
 * button that will be refused is the defect being fixed.
 */
function isPromiseLike<T>(value: unknown): value is PromiseLike<T> {
  return typeof value === 'object' && value !== null && typeof (value as PromiseLike<unknown>).then === 'function';
}

export function useEntraSyncPermission(
  initialPermission?: boolean | PromiseLike<boolean | undefined>,
): { canManage: boolean; loading: boolean } {
  const hasResolved = typeof initialPermission === 'boolean';
  const [canManage, setCanManage] = useState(hasResolved ? initialPermission === true : false);
  const [loading, setLoading] = useState(!hasResolved);

  useEffect(() => {
    if (typeof initialPermission === 'boolean') {
      setCanManage(initialPermission);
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
        const allowed = typeof resolved === 'boolean' ? resolved : await canManageEntraSync();
        if (!cancelled) setCanManage(allowed === true);
      } catch {
        if (!cancelled) setCanManage(false);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [initialPermission]);

  return { canManage, loading };
}
