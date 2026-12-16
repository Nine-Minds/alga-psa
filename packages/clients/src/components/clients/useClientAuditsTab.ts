'use client';

import { useEffect, useState } from 'react';

export interface ClientAuditsTabGate {
  visible: boolean;
  loading: boolean;
}

/**
 * Visibility gate for the client "Audits" tab: shown only when the current user
 * has asset:read. Probing the permission (rather than inferring it from the
 * composition layer merely supplying a renderer) keeps a permitted-but-never-
 * audited client showing the tab, and keeps a user without asset:read from
 * opening it onto a refusal. Any probe failure resolves hidden.
 *
 * The probe arrives as a callback because it belongs to @alga-psa/assets, which
 * this package may not import — the same seam as `renderClientAudits`.
 */
function isPromiseLike<T>(value: unknown): value is PromiseLike<T> {
  return typeof value === 'object' && value !== null && typeof (value as PromiseLike<unknown>).then === 'function';
}

export function useClientAuditsTab(
  probe?: () => Promise<boolean>,
  initialAllowed?: boolean | PromiseLike<boolean | undefined>,
): ClientAuditsTabGate {
  const hasInitial = typeof initialAllowed === 'boolean';
  const [visible, setVisible] = useState(hasInitial ? initialAllowed === true : false);
  const [loading, setLoading] = useState(hasInitial ? false : Boolean(probe || initialAllowed));

  useEffect(() => {
    if (typeof initialAllowed === 'boolean') {
      // Server-resolved probe result; no client round trip needed.
      setVisible(initialAllowed);
      setLoading(false);
      return;
    }
    if (!probe && !isPromiseLike<boolean | undefined>(initialAllowed)) {
      setVisible(false);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    (async () => {
      try {
        let resolved: boolean | undefined;
        if (isPromiseLike<boolean | undefined>(initialAllowed)) {
          resolved = await Promise.resolve(initialAllowed).catch(() => undefined);
        }
        const allowed = typeof resolved === 'boolean'
          ? resolved
          : probe
            ? await probe()
            : false;
        if (!cancelled) setVisible(allowed === true);
      } catch {
        if (!cancelled) setVisible(false);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [probe, initialAllowed]);

  return { visible, loading };
}
