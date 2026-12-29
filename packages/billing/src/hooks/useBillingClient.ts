'use client';

import { useCallback, useEffect, useState } from 'react';
import type { IClient } from '@alga-psa/types';
import { cadenceNamesMatch } from '@alga-psa/shared/billingClients/clientCadenceFrequencyRule';
import { getClientByIdForBilling, type BillingClient } from '../actions/billingClientsActions';
import { isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';

interface LoadedBillingClient {
  clientId: string;
  contractProfileId: string | null | undefined;
  client: BillingClient | null;
  error: unknown;
}

export interface UseBillingClientResult {
  /** The client for `clientId`, or null while loading, when unset, or when it was not found. */
  client: BillingClient | null;
  isLoading: boolean;
  /** The failure from the last lookup of the current id (a returned action error or a throw). */
  error: unknown;
  /** Seed the cache with a client the caller already has (e.g. a quick-added one), skipping the lookup. */
  prime: (client: IClient) => void;
}

/**
 * Details of the one client a billing screen has selected (currency, region, name), looked up
 * by id. Billing screens use the async ClientPicker, so they no longer hold a tenant client
 * list to read these from.
 *
 * Results are keyed by client id, so a slow response for a previously selected client is
 * ignored and can never be applied to the current selection.
 *
 * A contract screen also passes the billing profile chosen for the contract
 * (null for none) and reads the cycle its lines bill on with `lineBillingCycleOf`.
 */
export function useBillingClient(
  clientId: string | null | undefined,
  contractProfileId?: string | null,
): UseBillingClientResult {
  const [loaded, setLoaded] = useState<LoadedBillingClient | null>(null);

  useEffect(() => {
    if (!clientId) return;
    let cancelled = false;
    void (async () => {
      try {
        const result = contractProfileId === undefined
          ? await getClientByIdForBilling(clientId)
          : await getClientByIdForBilling(clientId, { contractProfileId });
        if (cancelled) return;
        if (isActionMessageError(result) || isActionPermissionError(result)) {
          setLoaded({ clientId, contractProfileId, client: null, error: result });
          return;
        }
        setLoaded({ clientId, contractProfileId, client: result, error: null });
      } catch (error) {
        if (!cancelled) setLoaded({ clientId, contractProfileId, client: null, error });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [clientId, contractProfileId]);

  const prime = useCallback((client: IClient) => {
    setLoaded({ clientId: client.client_id, contractProfileId, client, error: null });
  }, [contractProfileId]);

  const current = clientId && loaded?.clientId === clientId ? loaded : null;
  return {
    client: current?.client ?? null,
    // Another profile leaves the client as it is; only the cycle is still unknown.
    isLoading: Boolean(clientId) && (current === null || current.contractProfileId !== contractProfileId),
    error: current?.error ?? null,
    prime,
  };
}

/** The cycle a line of the contract being written bills on, or null while it is not known. */
export function lineBillingCycleOf(client: BillingClient | null | undefined): string | null {
  return client?.line_billing_cycle ?? client?.billing_cycle ?? null;
}

/** Whether that cycle comes from the contract's billing profile rather than from the client. */
export function billsOnProfileCycle(client: BillingClient | null | undefined): boolean {
  return Boolean(client?.line_billing_cycle) && !cadenceNamesMatch(client?.line_billing_cycle, client?.billing_cycle);
}
