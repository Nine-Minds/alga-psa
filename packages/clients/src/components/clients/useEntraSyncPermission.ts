'use client';

import { useEffect, useState } from 'react';
import { canManageEntraSync } from '../../actions/entraClientSyncActions';

/**
 * Whether this user may start an Entra sync, probed the same way the equipment
 * tab probes inventory:read. Any probe failure resolves to "no": showing a
 * button that will be refused is the defect being fixed.
 */
export function useEntraSyncPermission(initialPermission?: boolean | PromiseLike<boolean>): { canManage: boolean; loading: boolean } {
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
    (async () => {
      try {
        const allowed = await (initialPermission ?? canManageEntraSync());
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
