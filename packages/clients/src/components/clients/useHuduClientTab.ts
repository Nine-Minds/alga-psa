'use client';

import { useEffect, useState } from 'react';
import { isEnterprise } from '@alga-psa/core';

export interface HuduClientTabGate {
  visible: boolean;
  loading: boolean;
}

/**
 * Visibility gate for the client "Hudu" tab (F070): EE edition, then a light
 * edition-swapped probe — Hudu connected AND this client mapped. Any probe
 * failure resolves hidden.
 */
export function useHuduClientTab(
  clientId: string,
  initialContext?: { connected: boolean; mapped: boolean }
): HuduClientTabGate {
  const enabled = isEnterprise;
  const hasInitial = initialContext !== undefined;

  const [context, setContext] = useState<{ connected: boolean; mapped: boolean } | null>(initialContext ?? null);
  const [checking, setChecking] = useState(false);

  useEffect(() => {
    if (!enabled || !clientId) {
      setContext(null);
      return;
    }
    if (hasInitial) {
      // Server-resolved probe result; no client round trip needed.
      setContext(initialContext ?? null);
      setChecking(false);
      return;
    }
    let cancelled = false;
    setChecking(true);
    (async () => {
      try {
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
  }, [enabled, clientId, hasInitial, initialContext?.connected, initialContext?.mapped]);

  return {
    visible: enabled && context?.connected === true && context?.mapped === true,
    loading: checking,
  };
}
