'use client';

import { useEffect, useState } from 'react';
import { checkCurrentUserPermissions } from '@alga-psa/auth/actions/permissionActions';

export interface AlgaPayPermissionState {
  canManageConnection: boolean;
  loaded: boolean;
}

const EMPTY_STATE: AlgaPayPermissionState = {
  canManageConnection: false,
  loaded: false,
};

/**
 * Checks whether the current user holds `algapay:manage_connection`.
 * Only queries when `enabled` is true (i.e. when the `alga-pay` feature flag is active),
 * keeping the default flag-off path completely silent.
 */
export function useAlgaPayPermission(enabled: boolean): AlgaPayPermissionState {
  const [state, setState] = useState<AlgaPayPermissionState>(EMPTY_STATE);

  useEffect(() => {
    if (!enabled) {
      setState({ canManageConnection: false, loaded: true });
      return;
    }

    let cancelled = false;
    setState(EMPTY_STATE);

    checkCurrentUserPermissions([{ resource: 'algapay', action: 'manage_connection' }])
      .then((results) => {
        if (cancelled) return;
        const granted = results.some(
          (result) =>
            result.resource === 'algapay' &&
            result.action === 'manage_connection' &&
            result.granted,
        );
        setState({ canManageConnection: granted, loaded: true });
      })
      .catch(() => {
        if (!cancelled) {
          setState({ canManageConnection: false, loaded: true });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [enabled]);

  return state;
}
