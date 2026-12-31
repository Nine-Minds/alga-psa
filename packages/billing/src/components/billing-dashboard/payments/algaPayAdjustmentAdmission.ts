'use client';

import { useSyncExternalStore } from 'react';
import { getActionErrorMessageKey } from '@alga-psa/ui/lib/errorHandling';
import {
  discoverAlgaPayInvoiceAdjustmentsAction,
  discoverAlgaPayCollectionsAdjustmentsAction,
} from '../../../actions/algapayAdjustmentActions';

export type AdjustmentDiscovery = Extract<
  Awaited<ReturnType<typeof discoverAlgaPayInvoiceAdjustmentsAction>>, { kind: 'settlements' }
>;
export type DiscoveryFailure = 'disabled' | 'permissionDenied' | 'sourceUnavailable' | 'previewUnavailable';

type Eligibility = {
  closed: boolean;
  checking: boolean;
  discovery?: AdjustmentDiscovery;
  failure?: DiscoveryFailure;
};

/** One ordered discovery scope shared by an entry and its open adjustment dialog. */
export function createAdjustmentAdmission(invoiceId: string, transactionReference?: string) {
  let eligibility: Eligibility = { closed: false, checking: false };
  let version = 0;
  const listeners = new Set<() => void>();

  function publish(next: Eligibility) {
    eligibility = next;
    listeners.forEach(listener => listener());
  }

  function close() {
    if (!eligibility.closed) publish({ ...eligibility, closed: true, checking: false });
  }

  async function refresh(signal: AbortSignal): Promise<DiscoveryFailure | undefined> {
    if (eligibility.closed) return 'disabled';
    if (signal.aborted) return 'previewUnavailable';
    const request = ++version;
    const current = () => request === version && !eligibility.closed && !signal.aborted;
    const cancel = () => {
      if (request === version && eligibility.checking) {
        publish({ ...eligibility, checking: false });
      }
    };
    signal.addEventListener('abort', cancel, { once: true });
    publish({ ...eligibility, checking: true });
    try {
      const result = await (transactionReference
        ? discoverAlgaPayCollectionsAdjustmentsAction({ invoiceId, transactionReference })
        : discoverAlgaPayInvoiceAdjustmentsAction({ invoiceId }));
      if (!current()) return eligibility.closed ? 'disabled' : 'previewUnavailable';
      if ('kind' in result && result.kind === 'settlements') {
        publish({ closed: false, checking: false, discovery: result });
        return;
      }
      const key = getActionErrorMessageKey(result);
      if (key === 'msp/billing:payments.adjustments.disabled') {
        close();
        return 'disabled';
      }
      const failure = key === 'msp/billing:payments.adjustments.permissionDenied' ? 'permissionDenied' : 'sourceUnavailable';
      publish({ ...eligibility, checking: false, failure });
      return failure;
    } catch {
      if (current()) publish({ ...eligibility, checking: false, failure: 'previewUnavailable' });
      return 'previewUnavailable';
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  }

  return {
    getEligibility: () => eligibility,
    isClosed: () => eligibility.closed,
    close,
    refresh,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

export type AdjustmentAdmission = ReturnType<typeof createAdjustmentAdmission>;

export function useAdjustmentEligibility(admission: AdjustmentAdmission) {
  return useSyncExternalStore(admission.subscribe, admission.getEligibility, admission.getEligibility);
}
