'use client';

import { useEffect, useState } from 'react';
import { checkCurrentUserPermissions } from '@alga-psa/auth/actions/permissionActions';

export interface AlgaPayPermissionState {
  canManageConnection: boolean;
  canRefund: boolean;
  canWithdraw: boolean;
  canResolveDiscrepancy: boolean;
  canViewPayments: boolean;
  loaded: boolean;
}

const EMPTY_STATE: AlgaPayPermissionState = {
  canManageConnection: false,
  canRefund: false,
  canWithdraw: false,
  canResolveDiscrepancy: false,
  canViewPayments: false,
  loaded: false,
};

const DISABLED_STATE: AlgaPayPermissionState = {
  canManageConnection: false,
  canRefund: false,
  canWithdraw: false,
  canResolveDiscrepancy: false,
  canViewPayments: false,
  loaded: true,
};

const ALGAPAY_STAFF_PERMISSION_CHECKS = [
  { resource: 'algapay', action: 'manage_connection' },
  { resource: 'algapay', action: 'refund' },
  { resource: 'algapay', action: 'withdraw' },
  { resource: 'invoice', action: 'read' },
  { resource: 'billing', action: 'read' },
  { resource: 'invoice', action: 'update' },
  { resource: 'billing', action: 'update' },
] as const;

/**
 * Resolves the caller's AlgaPay connection management and operational billing permissions.
 * Only queries when `enabled` is true (i.e. when the `alga-pay` feature flag is active),
 * keeping the default flag-off path completely silent.
 */
export function useAlgaPayPermission(enabled: boolean): AlgaPayPermissionState {
  const [state, setState] = useState<AlgaPayPermissionState>(EMPTY_STATE);

  useEffect(() => {
    if (!enabled) {
      setState(DISABLED_STATE);
      return;
    }

    let cancelled = false;
    setState(EMPTY_STATE);

    checkCurrentUserPermissions([...ALGAPAY_STAFF_PERMISSION_CHECKS])
      .then((results) => {
        if (cancelled) return;
        const has = (resource: string, action: string) =>
          results.some(
            (result) =>
              result.resource === resource && result.action === action && result.granted,
          );

        const canManageConnection = has('algapay', 'manage_connection');
        const canRefund = has('algapay', 'refund');
        const canWithdraw = has('algapay', 'withdraw');
        const canReadBilling = has('invoice', 'read') || has('billing', 'read');
        const canUpdateBilling = has('invoice', 'update') || has('billing', 'update');

        setState({
          canManageConnection,
          canRefund,
          canWithdraw,
          canResolveDiscrepancy: canManageConnection || canWithdraw || canUpdateBilling,
          canViewPayments: canManageConnection || canRefund || canWithdraw || canReadBilling,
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
