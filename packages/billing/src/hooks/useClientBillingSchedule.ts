'use client';

import { useEffect, useState } from 'react';
import { getClientBillingCycleAnchor, type NewLineContract } from '@alga-psa/billing/actions/billingCycleAnchorActions';
import { withBillingCycle } from '@alga-psa/shared/billingClients/billingCycleAnchors';
import { isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import type { FirstInvoiceClientSchedule } from '../lib/firstInvoiceDate';

export type ClientBillingScheduleState = {
  /** True while a fetch for the current client and contract is outstanding. */
  isLoading: boolean;
  /** The client's billing cycle and anchor, or `null` if there is none to load or the fetch failed/was forbidden. */
  schedule: FirstInvoiceClientSchedule | null;
  /** The schedule a new line of `contract` bills on: `schedule`, on the cycle of the profile that invoices it. */
  newLineSchedule: FirstInvoiceClientSchedule | null;
};

type InternalState =
  | { status: 'idle' }
  | { status: 'loading'; key: string }
  | {
      status: 'ready';
      key: string;
      schedule: FirstInvoiceClientSchedule | null;
      newLineSchedule: FirstInvoiceClientSchedule | null;
    };

/**
 * Loads the client's billing schedule once per call site. Surfaces call this
 * once and pass the result down to rows/editors, so nothing fetches per row.
 * A failed or forbidden fetch resolves to `schedule: null` (callers then show
 * no date) rather than a guessed one. Pass `enabled: false` to skip the fetch.
 */
export function useClientBillingSchedule(
  clientId: string | null | undefined,
  enabled: boolean = true,
  contract?: NewLineContract,
): ClientBillingScheduleState {
  const [state, setState] = useState<InternalState>({ status: 'idle' });
  const contractKey = contract ? JSON.stringify([contract.contractId, contract.contractProfileId]) : '';
  const key = `${clientId}|${contractKey}`;

  useEffect(() => {
    if (!enabled || !clientId) {
      setState({ status: 'idle' });
      return;
    }

    let cancelled = false;
    setState({ status: 'loading', key });
    (contract ? getClientBillingCycleAnchor(clientId, contract) : getClientBillingCycleAnchor(clientId))
      .then((config) => {
        if (cancelled) return;
        const usable = !isActionMessageError(config) && !isActionPermissionError(config);
        const schedule = usable ? { billingCycle: config.billingCycle, anchor: config.anchor } : null;
        setState({
          status: 'ready',
          key,
          schedule,
          newLineSchedule: usable && schedule ? withBillingCycle(schedule, config.newLineBillingCycle) : null,
        });
      })
      .catch((error) => {
        console.error('Failed to load client billing schedule', error);
        if (!cancelled) {
          setState({ status: 'ready', key, schedule: null, newLineSchedule: null });
        }
      });

    return () => {
      cancelled = true;
    };
    // `key` carries `contract`, which callers build inline.
  }, [enabled, clientId, key]);

  const current = state.status === 'ready' && state.key === key ? state : null;
  return {
    isLoading: enabled && !!clientId && !current,
    schedule: current?.schedule ?? null,
    newLineSchedule: current?.newLineSchedule ?? null,
  };
}
