'use client';

import { useEffect, useMemo, useState } from 'react';
import { isActionMessageError, isActionPermissionError, type ActionMessageErrorShape, type ActionPermissionErrorShape } from '@alga-psa/ui/lib/errorHandling';

type LookupSuccess<T> = Exclude<T, ActionMessageErrorShape | ActionPermissionErrorShape>;

function isLookupSuccess<T>(value: T): value is LookupSuccess<T> {
  return !isActionMessageError(value) && !isActionPermissionError(value);
}

type LookupResult<T> =
  | { status: 'ready'; data: T }
  | { status: 'failed' };

/** A lookup belongs to the current loader and attempt, including before its effect runs. */
export function useMaterialLookup<T>(load: (() => Promise<T>) | undefined) {
  const [attempt, setAttempt] = useState(0);
  const request = useMemo(() => load ? { load, attempt } : undefined, [load, attempt]);
  const [settled, setSettled] = useState<{ request: NonNullable<typeof request>; result: LookupResult<LookupSuccess<T>> }>();

  useEffect(() => {
    if (!request) return;
    let cancelled = false;
    const settle = (result: LookupResult<LookupSuccess<T>>) => {
      if (!cancelled) setSettled({ request, result });
    };
    void (async () => {
      try {
        const data = await request.load();
        if (isLookupSuccess(data)) {
          settle({ status: 'ready', data });
        } else {
          settle({ status: 'failed' });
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
