'use client';

import { useEffect, useState } from 'react';
import { hasInventoryReadAccess } from '@alga-psa/inventory/actions';

export interface ClientEquipmentTabGate {
  visible: boolean;
  loading: boolean;
}

/**
 * Visibility gate for the client "Equipment" tab (F023): shown only when the
 * current user has inventory:read. Probing a dedicated permission action (rather
 * than inferring from an empty list) keeps a permitted-but-empty client showing
 * the tab. Any probe failure resolves hidden.
 */
function isPromiseLike<T>(value: unknown): value is PromiseLike<T> {
  return typeof value === 'object' && value !== null && typeof (value as PromiseLike<unknown>).then === 'function';
}

export function useClientEquipmentTab(
  initialAllowed?: boolean | PromiseLike<boolean | undefined>,
): ClientEquipmentTabGate {
  const hasInitial = typeof initialAllowed === 'boolean';
  const [visible, setVisible] = useState(hasInitial ? initialAllowed === true : false);
  const [loading, setLoading] = useState(!hasInitial);

  useEffect(() => {
    if (typeof initialAllowed === 'boolean') {
      setVisible(initialAllowed);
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
        const allowed = typeof resolved === 'boolean' ? resolved : await hasInventoryReadAccess();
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
  }, [initialAllowed]);

  return { visible, loading };
}
