'use client';

import { useEffect, useState } from 'react';
import { checkCurrentUserPermissions } from '@alga-psa/auth/actions';

/** Whether the user may change projects. False until the answer is there; a screen that is read-only anyway does not ask. */
export function useProjectUpdatePermission(enabled: boolean): boolean {
  const [granted, setGranted] = useState(false);
  useEffect(() => {
    setGranted(false);
    if (!enabled) return;
    let cancelled = false;
    checkCurrentUserPermissions([{ resource: 'project', action: 'update' }])
      .then(([check]) => { if (!cancelled) setGranted(check?.granted === true); })
      .catch((error) => { if (!cancelled) console.error('Error checking project permission:', error); });
    return () => { cancelled = true; };
  }, [enabled]);
  return granted;
}
