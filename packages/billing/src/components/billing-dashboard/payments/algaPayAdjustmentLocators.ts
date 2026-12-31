'use client';

import type { AdjustmentReceipt } from './AlgaPayAdjustmentReceipt';

type Mode = AdjustmentReceipt['mode'];
type SubmissionRoute = { connectionId: string; currency: string };

const receiptPrefix = (invoiceId: string) => `algapay-adjustment:${invoiceId}:`;

export function adjustmentSlot(
  actorId: string,
  { invoiceId, paymentId, allocationId }: { invoiceId: string; paymentId: string; allocationId: string },
) {
  return receiptPrefix(invoiceId) + JSON.stringify([actorId, paymentId, allocationId]);
}

export function submissionDraftLocation(slot: string, key: string) {
  return `${slot}:${key}`;
}

function locators(prefix: string) {
  try {
    const matches: { location: string; key: string }[] = [];
    for (let index = localStorage.length - 1; index >= 0; index--) {
      const location = localStorage.key(index);
      const key = location?.startsWith(prefix) ? localStorage.getItem(location) : null;
      if (location && key) matches.push({ location, key });
    }
    return matches;
  } catch {
    return [];
  }
}

// Only active locators carry the original mode and settlement routing needed
// for recovery when the reviewed tab draft is gone.
export function saveActiveAdjustment(slot: string, key: string, mode: Mode, route: SubmissionRoute) {
  localStorage.setItem(`${slot}:${mode}:${route.connectionId}:${route.currency}:${key}`, key);
}

export function activeAdjustment(slot: string) {
  const prefix = `${slot}:`;
  const locator = locators(prefix)[0];
  if (!locator) return;
  const [mode, connectionId, currency] = locator.location.slice(prefix.length, -locator.key.length - 1).split(':');
  const originalMode: Mode | undefined = mode === 'refund' || mode === 'credit' || mode === 'repayment' || mode === 'split'
    ? mode : undefined;
  return {
    ...locator,
    mode: originalMode,
    route: connectionId && currency ? { connectionId, currency } : undefined,
  };
}

export function savedAdjustmentKeys(invoiceId: string) {
  return [...new Set(locators(receiptPrefix(invoiceId)).map(({ key }) => key))];
}

function archiveLocator(prefix: string, location: string, key: string, reason: 'completed' | 'rejected') {
  const slot = location.slice(0, location.lastIndexOf(']:') + 1);
  localStorage.setItem(`${prefix}${reason}:${slot.slice(prefix.length)}:${key}`, key);
  localStorage.removeItem(location);
  sessionStorage.removeItem(submissionDraftLocation(slot, key));
}

export function retireRejectedAdjustment(invoiceId: string, locator: NonNullable<ReturnType<typeof activeAdjustment>>) {
  archiveLocator(receiptPrefix(invoiceId), locator.location, locator.key, 'rejected');
}

export function retireCompletedAdjustment(key: string, source: AdjustmentReceipt['source']) {
  const prefix = receiptPrefix(source.invoiceId);
  for (const { location, key: saved } of locators(`${prefix}[`)) {
    if (saved !== key) continue;
    const end = location.lastIndexOf(']:');
    if (end === -1) continue;
    try {
      const [, paymentId, allocationId] = JSON.parse(location.slice(prefix.length, end + 1));
      if (paymentId === source.paymentId && allocationId === source.allocationId) {
        // Move only the locator for the authorized result. A newer submission
        // can already own a different locator in this settlement.
        archiveLocator(prefix, location, key, 'completed');
      }
    } catch {
      // An invalid locator or unavailable storage cannot suppress the receipt.
    }
  }
}
