'use client';

import { useEffect, useMemo, useState } from 'react';
import { isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';

type LookupResult<T> =
  | { status: 'ready'; data: T }
  | { status: 'failed' };

/** A lookup belongs to the current loader and attempt, including before its effect runs. */
export function useMaterialLookup<T>(load: (() => Promise<T>) | undefined) {
  const [attempt, setAttempt] = useState(0);
  const request = useMemo(() => load ? { load, attempt } : undefined, [load, attempt]);
  const [settled, setSettled] = useState<{ request: NonNullable<typeof request>; result: LookupResult<T> }>();

  useEffect(() => {
    if (!request) return;
    let cancelled = false;
    const settle = (result: LookupResult<T>) => {
      if (!cancelled) setSettled({ request, result });
    };
    void (async () => {
      try {
        const data = await request.load();
        if (isActionMessageError(data) || isActionPermissionError(data)) {
          settle({ status: 'failed' });
        } else {
          settle({ status: 'ready', data });
        }
      } catch {
        settle({ status: 'failed' });
      }
    })();
    return () => { cancelled = true; };
  }, [request]);

  const result = request
    ? settled?.request === request ? settled.result : { status: 'loading' as const }
    : { status: 'idle' as const };
  return { result, retry: () => setAttempt((current) => current + 1) };
}
