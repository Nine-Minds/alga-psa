'use client';

import { useEffect, useState } from 'react';
import { checkCurrentUserPermissions } from '@alga-psa/auth/actions/permissionActions';

export interface MarketplaceBillingPermissionState {
  canView: boolean;
  canMutate: boolean;
  loaded: boolean;
}

const LOADING_STATE: MarketplaceBillingPermissionState = {
  canView: false,
  canMutate: false,
  loaded: false,
};

const DISABLED_STATE: MarketplaceBillingPermissionState = {
  canView: false,
  canMutate: false,
  loaded: true,
};

const MARKETPLACE_BILLING_PERMISSION_CHECKS = [
  { resource: 'billing', action: 'read' },
  { resource: 'invoice', action: 'read' },
  { resource: 'billing', action: 'update' },
  { resource: 'client_contracts', action: 'update' },
] as const;

/**
 * Resolves the caller's billing read/update permissions for the Marketplace
 * Billing Issue Queue. Only queries when `enabled` is true (EE edition AND
 * `marketplace-core` flag enabled), keeping the default flag-off and CE paths
 * completely silent.
 */
export function useMarketplaceBillingPermission(
  enabled: boolean
): MarketplaceBillingPermissionState {
  const [state, setState] = useState<MarketplaceBillingPermissionState>(
    enabled ? LOADING_STATE : DISABLED_STATE
  );

  useEffect(() => {
    if (!enabled) {
      setState(DISABLED_STATE);
      return;
    }

    let cancelled = false;
    setState(LOADING_STATE);

    checkCurrentUserPermissions([...MARKETPLACE_BILLING_PERMISSION_CHECKS])
      .then((results) => {
        if (cancelled) return;
        const has = (resource: string, action: string) =>
          results.some(
            (result) =>
              result.resource === resource && result.action === action && result.granted
          );

        setState({
          canView: has('billing', 'read') || has('invoice', 'read'),
          canMutate: has('billing', 'update') || has('client_contracts', 'update'),
          loaded: true,
        });
      })
      .catch(() => {
        if (!cancelled) {
          setState(DISABLED_STATE);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [enabled]);

  return state;
}
