'use client';

import { useEffect, useState } from 'react';
import { getClientLogoChangeAccess } from '@alga-psa/clients/actions';

/**
 * Whether the current user can change a client's logo under both read and update
 * field policies. Defaults to `false` while loading and on probe failure so logo
 * edit controls stay hidden until access is confirmed.
 */
function isPromiseLike<T>(value: unknown): value is PromiseLike<T> {
  return typeof value === 'object' && value !== null && typeof (value as PromiseLike<unknown>).then === 'function';
}

export function useClientLogoChangeAccess(
  clientId: string,
  initialAccess?: boolean | PromiseLike<boolean | undefined>
): { canChangeLogo: boolean; loading: boolean } {
  const hasResolved = typeof initialAccess === 'boolean';
  const [canChangeLogo, setCanChangeLogo] = useState(hasResolved ? initialAccess === true : false);
  const [loading, setLoading] = useState(!hasResolved);

  useEffect(() => {
    if (typeof initialAccess === 'boolean') {
      setCanChangeLogo(initialAccess);
      setLoading(false);
      return;
    }
    if (!clientId) {
      setCanChangeLogo(false);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setCanChangeLogo(false);
    setLoading(true);
    (async () => {
      try {
        let resolved: boolean | undefined;
        if (isPromiseLike<boolean | undefined>(initialAccess)) {
          resolved = await Promise.resolve(initialAccess).catch(() => undefined);
        }
        const allowed = typeof resolved === 'boolean'
          ? resolved
          : await getClientLogoChangeAccess(clientId);
        if (!cancelled) setCanChangeLogo(allowed === true);
      } catch {
        if (!cancelled) setCanChangeLogo(false);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [clientId, initialAccess]);

  return { canChangeLogo, loading };
}
