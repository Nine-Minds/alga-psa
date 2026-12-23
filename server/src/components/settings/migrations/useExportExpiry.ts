'use client';

import { useEffect, useReducer } from 'react';
import type { TenantExportJobRecord } from '@/lib/migrations/types';

/** Refresh at the next expiry even when no export is active and polling stopped. */
export function useExportExpiry(records: readonly Pick<TenantExportJobRecord, 'state' | 'expiresAt'>[]): number {
  const [, refresh] = useReducer((value: number) => value + 1, 0);
  const now = Date.now();
  const next = Math.min(...records.filter(record => record.state === 'completed' && record.expiresAt)
    .map(record => new Date(record.expiresAt!).getTime()).filter(expiry => expiry > now));
  useEffect(() => {
    if (!Number.isFinite(next)) return;
    const timer = setTimeout(refresh, Math.min(Math.max(0, next - Date.now()), 2_147_483_647));
    return () => clearTimeout(timer);
  }, [next, now]);
  return now;
}
