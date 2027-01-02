'use client';

import { useEffect, useState } from 'react';
import { checkCurrentUserPermissions } from '@alga-psa/auth/actions/permissionActions';
import type { BillingArea } from '@alga-psa/authorization/bundles/catalog';

export interface BillingAreaAccessState {
  /** True when a policy bundle narrows the caller's billing read to named billing areas. */
  narrowed: boolean;
  /** The areas a narrowed caller may read; empty when the caller is not narrowed. */
  permittedAreas: readonly BillingArea[];
}

const NOT_NARROWED: BillingAreaAccessState = { narrowed: false, permittedAreas: [] };

/**
 * Whether a `billing_areas` bundle rule narrows the caller's billing read. A narrowed caller is granted
 * `billing:read` for at least one of `areas` while the untagged `billing:read` is refused. A caller without
 * `billing:read` at all is not narrowed and keeps today's dashboard. Only queries when `enabled`.
 */
export function useBillingAreaAccess(
  enabled: boolean,
  areas: readonly BillingArea[]
): BillingAreaAccessState {
  const [state, setState] = useState<BillingAreaAccessState>(NOT_NARROWED);
  const areasKey = areas.join('|');

  useEffect(() => {
    if (!enabled || areasKey === '') {
      setState(NOT_NARROWED);
      return;
    }

    const requestedAreas = areasKey.split('|') as BillingArea[];
    let cancelled = false;

    checkCurrentUserPermissions([
      { resource: 'billing', action: 'read' },
      ...requestedAreas.map((area) => ({ resource: 'billing', action: 'read', billingAreas: [area] })),
    ])
      .then((results) => {
        if (cancelled) return;
        // Results come back in request order; the area checks share resource and action, so match by index.
        const permittedAreas = requestedAreas.filter((_, index) => results[index + 1]?.granted === true);
        const narrowed = results[0]?.granted !== true && permittedAreas.length > 0;
        setState(narrowed ? { narrowed, permittedAreas } : NOT_NARROWED);
      })
      .catch(() => {
        if (!cancelled) setState(NOT_NARROWED);
      });

    return () => {
      cancelled = true;
    };
  }, [enabled, areasKey]);

  return state;
}
