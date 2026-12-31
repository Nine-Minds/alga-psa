'use client';

import { useSyncExternalStore } from 'react';

/** One admission decision shared by an entry and its open adjustment dialog. */
export function createAdjustmentAdmission() {
  let closed = false;
  const listeners = new Set<() => void>();

  return {
    isClosed: () => closed,
    close() {
      if (closed) return;
      closed = true;
      listeners.forEach(listener => listener());
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

export type AdjustmentAdmission = ReturnType<typeof createAdjustmentAdmission>;

export function useAdjustmentAdmissionClosed(admission: AdjustmentAdmission) {
  return useSyncExternalStore(admission.subscribe, admission.isClosed, admission.isClosed);
}
