'use client';

import { useEffect, useState } from 'react';
import { isEnterprise } from '@alga-psa/core/features';

export interface HuduClientTabGate {
  visible: boolean;
  loading: boolean;
}

/**
 * Visibility gate for the client "Hudu" tab (F070): EE edition, then a light
 * edition-swapped probe — Hudu connected AND this client mapped. Any probe
 * failure resolves hidden.
 */
type HuduContext = { connected: boolean; mapped: boolean };

function isPromiseLike<T>(value: unknown): value is PromiseLike<T> {
  return typeof value === 'object' && value !== null && typeof (value as PromiseLike<unknown>).then === 'function';
}

export function useHuduClientTab(
  clientId: string,
  initialContext?: HuduContext | PromiseLike<HuduContext | undefined>
): HuduClientTabGate {
  const enabled = isEnterprise;
  const syncInitial = initialContext !== undefined && !isPromiseLike<HuduContext | undefined>(initialContext)
    ? initialContext
    : undefined;

  const [context, setContext] = useState<HuduContext | null>(syncInitial ?? null);
  const [checking, setChecking] = useState(false);

  useEffect(() => {
    if (!enabled || !clientId) {
      setContext(null);
      setChecking(false);
      return;
    }
    if (syncInitial !== undefined) {
      // Server-resolved probe result; no client round trip needed.
      setContext(syncInitial);
      setChecking(false);
      return;
    }
    let cancelled = false;
    setChecking(true);
    (async () => {
      try {
        let resolved: HuduContext | undefined;
        if (isPromiseLike<HuduContext | undefined>(initialContext)) {
          resolved = await Promise.resolve(initialContext).catch(() => undefined);
        }
        if (resolved !== undefined) {
          if (!cancelled) setContext(resolved);
          return;
        }
        const { getHuduClientContext } = await import(
          '@enterprise/lib/actions/integrations/huduDataActions'
        );
        const result = await getHuduClientContext(clientId);
        if (!cancelled) setContext(result);
      } catch {
        if (!cancelled) setContext({ connected: false, mapped: false });
      } finally {
        if (!cancelled) setChecking(false);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, clientId, initialContext]);

  return {
    visible: enabled && context?.connected === true && context?.mapped === true,
    loading: checking,
  };
}
