'use client';

import { useSyncExternalStore } from 'react';
import { readAlgaPayAdjustmentAction } from '../../../actions/algapayAdjustmentActions';
import type { AdjustmentReceipt } from './AlgaPayAdjustmentReceipt';

type ReceiptRead =
  | { kind: 'authorized'; receipt: AdjustmentReceipt }
  | { kind: 'unavailable' | 'denied' | 'mismatched' | 'superseded' };

function sameSettlement(left: AdjustmentReceipt['source'], right: AdjustmentReceipt['source']) {
  return left.invoiceId === right.invoiceId && left.paymentId === right.paymentId
    && left.allocationId === right.allocationId && left.transactionId === right.transactionId
    && left.connectionId === right.connectionId && left.clientId === right.clientId
    && left.billingProfileId === right.billingProfileId;
}

/** One memory-only receipt store for an invoice entry or a Collections payment row. */
export function createAdjustmentReceipts(invoiceId: string, transactionReference?: string) {
  const listeners = new Set<() => void>();
  const ids = new Map<string, string>();
  const latest = new Map<string, number>();
  const revoked = new Set<string>();
  const notified = new Set<string>();
  let sequence = 0;
  let scope = 0;
  let active = false;
  let entries = new Map<string, { key: string; receipt: AdjustmentReceipt }>();

  function publish(next: typeof entries) {
    entries = next;
    listeners.forEach(listener => listener());
  }

  function revoke(key: string, id?: string) {
    // A denial retires all reads of this receipt already in flight, even
    // when they used a different locator or began after the denied request.
    latest.set(key, sequence);
    if (!id) return;
    latest.set(id, sequence);
    revoked.add(id);
    const next = new Map(entries);
    next.delete(id);
    publish(next);
  }

  return {
    activate() {
      active = true;
      return () => {
        active = false;
        scope++;
        ids.clear();
        latest.clear();
        notified.clear();
        revoked.clear();
        publish(new Map());
      };
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getSnapshot: () => entries,
    idFor: (key: string) => ids.get(key),
    isRevoked: (key: string) => revoked.has(ids.get(key) ?? ''),
    notifyOnce(key: string, id: string, onReserved: () => void) {
      if (!active || notified.has(id)) return;
      ids.set(key, id);
      notified.add(id);
      onReserved();
    },
    async read(key: string, matches?: (receipt: AdjustmentReceipt) => boolean): Promise<ReceiptRead> {
      if (!active) return { kind: 'superseded' };
      const version = ++sequence;
      const requestScope = scope;
      let result: Awaited<ReturnType<typeof readAlgaPayAdjustmentAction>> | undefined;
      try {
        result = await readAlgaPayAdjustmentAction({ invoiceId, submissionKey: key, transactionReference });
      } catch {
        // Transport failure leaves the last authorized snapshot intact.
      }
      if (!active || requestScope !== scope) return { kind: 'superseded' };
      const id = ids.get(key);
      if (!result || ('code' in result && result.code === 'source_unavailable')) {
        return { kind: version < (latest.get(key) ?? 0) ? 'superseded' : 'unavailable' };
      }
      if (!('kind' in result) || result.kind !== 'adjustment') {
        revoke(key, id);
        return { kind: 'code' in result && result.code === 'permission_denied' ? 'denied' : 'mismatched' };
      }
      const previous = entries.get(id ?? result.adjustmentId);
      if (result.source.invoiceId !== invoiceId
        || (transactionReference && result.source.transactionId !== transactionReference)
        || (id && id !== result.adjustmentId)
        || (previous && !sameSettlement(previous.receipt.source, result.source))
        || (matches && !matches(result))) {
        revoke(key, id);
        return { kind: 'mismatched' };
      }
      // The action has no aggregate receipt revision. Preserve a newer
      // successful snapshot even when an earlier request finishes last.
      if (version < Math.max(latest.get(key) ?? 0, latest.get(result.adjustmentId) ?? 0)) {
        return previous ? { kind: 'authorized', receipt: previous.receipt } : { kind: 'superseded' };
      }
      revoked.delete(result.adjustmentId);
      latest.set(key, version);
      latest.set(result.adjustmentId, version);
      const newLocator = id !== result.adjustmentId;
      ids.set(key, result.adjustmentId);
      if (newLocator || !previous || JSON.stringify(previous.receipt) !== JSON.stringify(result)) {
        publish(new Map(entries).set(result.adjustmentId, { key: previous?.key ?? key, receipt: result }));
      }
      return { kind: 'authorized', receipt: result };
    },
  };
}

export type AdjustmentReceipts = ReturnType<typeof createAdjustmentReceipts>;

export function useAdjustmentReceipts(store: AdjustmentReceipts) {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}
