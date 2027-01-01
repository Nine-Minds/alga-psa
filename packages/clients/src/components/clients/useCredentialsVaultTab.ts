'use client';

import { useEffect, useState } from 'react';
import { isEnterprise } from '@alga-psa/core/features';

export interface CredentialsVaultTabGate {
  visible: boolean;
  loading: boolean;
}

/**
 * Visibility gate for the unified client "Passwords" tab (credentials vault):
 * EE edition AND the credentials tier. The tier probe is edition-swapped (EE
 * server action; CE stub returns tierOk=false), so any probe failure resolves
 * hidden. Gate closed ⇒ the legacy Hudu-only Passwords tab keeps its current
 * registration.
 */
function isPromiseLike<T>(value: unknown): value is PromiseLike<T> {
  return typeof value === 'object' && value !== null && typeof (value as PromiseLike<unknown>).then === 'function';
}

export function useCredentialsVaultTab(
  initialTierOk?: boolean | PromiseLike<boolean | undefined>,
): CredentialsVaultTabGate {
  const enabled = isEnterprise;
  const hasInitial = typeof initialTierOk === 'boolean';

  const [tierOk, setTierOk] = useState(hasInitial ? initialTierOk === true : false);
  const [checking, setChecking] = useState(false);

  useEffect(() => {
    if (!enabled) {
      setTierOk(false);
      setChecking(false);
      return;
    }
    if (typeof initialTierOk === 'boolean') {
      // Server-resolved probe result; no client round trip needed.
      setTierOk(initialTierOk);
      setChecking(false);
      return;
    }
    let cancelled = false;
    setChecking(true);
    (async () => {
      try {
        let resolved: boolean | undefined;
        if (isPromiseLike<boolean | undefined>(initialTierOk)) {
          resolved = await Promise.resolve(initialTierOk).catch(() => undefined);
        }
        if (typeof resolved === 'boolean') {
          if (!cancelled) setTierOk(resolved);
          return;
        }
        const { getCredentialsContext } = await import(
          '@enterprise/lib/actions/credentials/credentialActions'
        );
        const result = await getCredentialsContext();
        if (!cancelled) setTierOk(result?.tierOk === true);
      } catch {
        if (!cancelled) setTierOk(false);
      } finally {
        if (!cancelled) setChecking(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [enabled, initialTierOk]);

  return {
    visible: enabled && tierOk,
    loading: checking,
  };
}
