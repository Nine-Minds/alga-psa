'use client';

import { useSyncExternalStore } from 'react';
import { getActionErrorMessageKey } from '@alga-psa/ui/lib/errorHandling';
import { readAlgaPayAdjustmentAction, submitAlgaPayAdjustmentAction } from '../../../actions/algapayAdjustmentActions';
import {
  recordRejectedAdjustment, retireCompletedAdjustment, startAdjustmentAttempt, type activeAdjustment,
} from './algaPayAdjustmentLocators';
import type { AdjustmentReceipt } from './AlgaPayAdjustmentReceipt';

type ReceiptRead =
  | { kind: 'authorized'; receipt: AdjustmentReceipt }
  | { kind: 'unavailable' | 'denied' | 'mismatched' | 'superseded' };

const definitiveRejections = new Set([
  'permissionDenied', 'invalidSubmission', 'openDispute', 'mappingRequired', 'staleQuote',
  'pendingAch', 'achServiceConfirmation', 'unsupportedCashMethod', 'refundConnectionUnavailable',
  'refundsDisabled', 'missingRefundGrant', 'refundWriterUnavailable', 'invalidRefundPayload',
].map(code => `msp/billing:payments.adjustments.${code}`));

function sameSettlement(left: AdjustmentReceipt['source'], right: AdjustmentReceipt['source']) {
  return left.invoiceId === right.invoiceId && left.paymentId === right.paymentId
    && left.allocationId === right.allocationId && left.transactionId === right.transactionId
    && left.connectionId === right.connectionId && left.clientId === right.clientId
    && left.billingProfileId === right.billingProfileId;
}

/** Owns submissions and in-memory receipts for an invoice entry or a Collections payment row. */
export function createAdjustmentReceipts(invoiceId: string, transactionReference?: string) {
  const listeners = new Set<() => void>();
  const ids = new Map<string, string>();
  const latest = new Map<string, number>();
  const revoked = new Set<string>();
  const notified = new Set<string>();
  const completedKeys = new Set<string>();
  // Keep the refresh callback across failed lookups until authorization confirms acceptance.
  const acceptanceCallbacks = new Map<string, () => void>();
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

  function notifyOnce(key: string, id: string) {
    const onAccepted = acceptanceCallbacks.get(key);
    if (!active || !onAccepted || revoked.has(id)) return;
    acceptanceCallbacks.delete(key);
    if (notified.has(id)) return;
    notified.add(id);
    onAccepted();
  }

  function watchAcceptance(key: string, matches: (receipt: AdjustmentReceipt) => boolean, onAccepted: () => void) {
    if (!settlementChecks.has(key)) settlementChecks.set(key, matches);
    if (!notified.has(ids.get(key) ?? '')) acceptanceCallbacks.set(key, onAccepted);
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

  async function read(key: string, matches?: (receipt: AdjustmentReceipt) => boolean): Promise<ReceiptRead> {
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
    if (result.outcome === 'complete') {
      completedKeys.add(key);
      retireCompletedAdjustment(key, result.source);
    }
    publish(entries, clearFailures(key, result.adjustmentId, version));
    notifyOnce(key, result.adjustmentId);
    return { kind: 'authorized', receipt: result };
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
        completedKeys.clear();
        acceptanceCallbacks.clear();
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
    isComplete: (key: string) => completedKeys.has(key),
    idFor: (key: string) => ids.get(key),
    isRevoked: (key: string) => revoked.has(ids.get(key) ?? ''),
    read,
    recover(key: string, matches: (receipt: AdjustmentReceipt) => boolean, onAccepted: () => void) {
      if (active) watchAcceptance(key, matches, onAccepted);
      return read(key, matches);
    },
    async submit(
      payload: Parameters<typeof submitAlgaPayAdjustmentAction>[0],
      locator: NonNullable<ReturnType<typeof activeAdjustment>>,
      retry: boolean,
      matches: (receipt: AdjustmentReceipt) => boolean,
      onAccepted: () => void,
    ) {
      const submissionScope = scope;
      const inScope = () => active && submissionScope === scope;
      const key = payload.submissionKey;
      if (!inScope() || locator.key !== key) return { kind: 'superseded' } as const;

      // An uncertain request may already have been accepted. A rejection of a
      // later retry cannot make that original request safe to replace. A retry
      // records a rejection only from a `rejected:` locator, so that marker
      // means every dispatch under the key was definitively rejected.
      const canRecordRejection = !retry || locator.rejected;
      // A pristine locator still stores the bare key. A dispatched attempt
      // leaves a token in storage even across reloads and missing receipts.
      const initialSubmission = !retry && locator.value === key;
      let attempt: ReturnType<typeof startAdjustmentAttempt>;
      try {
        attempt = startAdjustmentAttempt(locator);
      } catch {
        return { kind: 'storageUnavailable' } as const;
      }
      if (!attempt) return { kind: 'superseded' } as const;

      watchAcceptance(key, matches, onAccepted);
      let result: Awaited<ReturnType<typeof submitAlgaPayAdjustmentAction>>;
      try {
        result = await submitAlgaPayAdjustmentAction(payload);
      } catch {
        if (!inScope()) return { kind: 'superseded' } as const;
        return { kind: 'lost', recovery: read(key, matches) } as const;
      }
      if (!inScope()) return { kind: 'superseded' } as const;

      if ('kind' in result && result.kind === 'reserved') {
        if (revoked.has(result.adjustmentId)) return { kind: 'superseded' } as const;
        ids.set(key, result.adjustmentId);
        notifyOnce(key, result.adjustmentId);
        return { kind: 'reserved', result, recovery: read(key, matches) } as const;
      }

      const errorKey = getActionErrorMessageKey(result);
      const definitivelyRejected = errorKey === 'msp/billing:payments.adjustments.disabled'
        // Closed admission says nothing about an earlier dispatch.
        ? initialSubmission || locator.rejected
        : errorKey && definitiveRejections.has(errorKey);
      // Persist the submission decision before the independent receipt read.
      // The locator only records it if this attempt still owns the key.
      if (canRecordRejection && !ids.has(key) && definitivelyRejected) {
        recordRejectedAdjustment(attempt);
      }
      if (errorKey === 'msp/billing:payments.adjustments.staleQuote') {
        return { kind: 'stale', result } as const;
      }

      return { kind: 'rejected', result, recovery: read(key, matches) } as const;
    },
  };
}

export type AdjustmentReceipts = ReturnType<typeof createAdjustmentReceipts>;

export function useAdjustmentReceipts(store: AdjustmentReceipts) {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}
