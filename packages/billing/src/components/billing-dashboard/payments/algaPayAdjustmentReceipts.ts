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
  const settlementChecks = new Map<string, (receipt: AdjustmentReceipt) => boolean>();
  let sequence = 0;
  let scope = 0;
  let active = false;
  let snapshot = {
    entries: new Map<string, { key: string; receipt: AdjustmentReceipt }>(),
    failedKeys: new Map<string, number>(),
  };

  function publish(entries = snapshot.entries, failedKeys = snapshot.failedKeys) {
    if (entries === snapshot.entries && failedKeys === snapshot.failedKeys) return;
    snapshot = { entries, failedKeys };
    listeners.forEach(listener => listener());
  }

  function clearFailures(key: string, id?: string, version = sequence) {
    let next = snapshot.failedKeys;
    for (const [failedKey, failedVersion] of snapshot.failedKeys) {
      if (failedVersion > version || (key !== failedKey && (!id || ids.get(failedKey) !== id))) continue;
      if (next === snapshot.failedKeys) next = new Map(next);
      next.delete(failedKey);
    }
    return next;
  }

  function notifyOnce(key: string, id: string, onReserved: () => void) {
    if (!active || notified.has(id) || revoked.has(id)) return;
    ids.set(key, id);
    notified.add(id);
    onReserved();
  }

  function revoke(key: string, id?: string) {
    // A denial retires all reads of this receipt already in flight, even
    // when they used a different locator or began after the denied request.
    latest.set(key, sequence);
    const failedKeys = clearFailures(key, id);
    if (!id) {
      publish(snapshot.entries, failedKeys);
      return;
    }
    latest.set(id, sequence);
    revoked.add(id);
    const entries = new Map(snapshot.entries);
    entries.delete(id);
    publish(entries, failedKeys);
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
        settlementChecks.clear();
        publish(new Map(), new Map());
      };
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getSnapshot: () => snapshot,
    idFor: (key: string) => ids.get(key),
    isRevoked: (key: string) => revoked.has(ids.get(key) ?? ''),
    notifyOnce,
    trackSubmission(key: string, onReserved: () => void) {
      const submissionScope = scope;
      return (id: string) => {
        if (!active || submissionScope !== scope || revoked.has(id)) return false;
        notifyOnce(key, id, onReserved);
        return true;
      };
    },
    async read(key: string, matches?: (receipt: AdjustmentReceipt) => boolean): Promise<ReceiptRead> {
      if (!active) return { kind: 'superseded' };
      if (matches && !settlementChecks.has(key)) settlementChecks.set(key, matches);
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
        if (version < Math.max(latest.get(key) ?? 0, latest.get(id ?? '') ?? 0, snapshot.failedKeys.get(key) ?? 0)
          || (id && revoked.has(id))) return { kind: 'superseded' };
        publish(snapshot.entries, new Map(snapshot.failedKeys).set(key, version));
        return { kind: 'unavailable' };
      }
      if (!('kind' in result) || result.kind !== 'adjustment') {
        revoke(key, id);
        return { kind: 'code' in result && result.code === 'permission_denied' ? 'denied' : 'mismatched' };
      }
      const previous = snapshot.entries.get(id ?? result.adjustmentId);
      const expectedSettlement = settlementChecks.get(key);
      if (result.source.invoiceId !== invoiceId
        || (transactionReference && result.source.transactionId !== transactionReference)
        || (id && id !== result.adjustmentId)
        || (previous && !sameSettlement(previous.receipt.source, result.source))
        || expectedSettlement?.(result) === false
        || matches?.(result) === false) {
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
      const entries = newLocator || !previous || JSON.stringify(previous.receipt) !== JSON.stringify(result)
        ? new Map(snapshot.entries).set(result.adjustmentId, { key: previous?.key ?? key, receipt: result })
        : snapshot.entries;
      publish(entries, clearFailures(key, result.adjustmentId, version));
      return { kind: 'authorized', receipt: result };
    },
  };
}

export type AdjustmentReceipts = ReturnType<typeof createAdjustmentReceipts>;

export function useAdjustmentReceipts(store: AdjustmentReceipts) {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}
