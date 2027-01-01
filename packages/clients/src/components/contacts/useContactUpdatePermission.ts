'use client';

import { useEffect, useState } from 'react';
import { checkCurrentUserPermission } from '@alga-psa/auth/actions';

export interface ContactUpdatePermissionState {
  canUpdate: boolean;
  loading: boolean;
}

export function useContactUpdatePermission(
  providedPermission?: boolean | PromiseLike<boolean>,
): ContactUpdatePermissionState {
  const [state, setState] = useState<ContactUpdatePermissionState>(() =>
    typeof providedPermission === 'boolean'
      ? { canUpdate: providedPermission, loading: false }
      : { canUpdate: false, loading: true },
  );

  useEffect(() => {
    if (typeof providedPermission === 'boolean') {
      setState({ canUpdate: providedPermission, loading: false });
      return;
    }

    let cancelled = false;
    setState({ canUpdate: false, loading: true });

    void (async () => {
      try {
        const allowed = providedPermission
          ? await providedPermission
          : await checkCurrentUserPermission('contact', 'update');
        if (!cancelled) {
          setState({ canUpdate: allowed === true, loading: false });
        }
      } catch {
        if (!cancelled) {
          setState({ canUpdate: false, loading: false });
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [providedPermission]);

  if (typeof providedPermission === 'boolean') {
    return { canUpdate: providedPermission, loading: false };
  }

  return state;
}
