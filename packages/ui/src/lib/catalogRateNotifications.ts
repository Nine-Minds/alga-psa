'use client';

import { useContext } from 'react';
import { SessionContext } from 'next-auth/react';

const CHANNEL = 'alga-catalog-rate-changes';

interface CatalogRateChange {
  tenant: string;
  serviceId?: string;
}

const subscribers = new Set<(change: CatalogRateChange) => void>();
let channel: BroadcastChannel | undefined;

function openChannel(): BroadcastChannel | undefined {
  try {
    if (typeof window.BroadcastChannel === 'function') return new window.BroadcastChannel(CHANNEL);
  } catch {
    // Focus, visibility restoration and revision polling cover unavailable channels.
  }
}

function dispatch(change: CatalogRateChange) {
  for (const subscriber of subscribers) subscriber(change);
}

export function subscribeToCatalogRateChanges(subscriber: (change: CatalogRateChange) => void): () => void {
  if (subscribers.size === 0) {
    channel = openChannel();
    if (channel) {
      channel.onmessage = ({ data }: MessageEvent<Partial<CatalogRateChange> | null>) => {
        if (typeof data?.tenant !== 'string') return;
        if (data.serviceId !== undefined && typeof data.serviceId !== 'string') return;
        dispatch({ tenant: data.tenant, serviceId: data.serviceId });
      };
    }
  }
  subscribers.add(subscriber);
  return () => {
    subscribers.delete(subscriber);
    if (subscribers.size === 0) {
      channel?.close();
      channel = undefined;
    }
  };
}

export function notifyCatalogRateChange(tenant: string | undefined, serviceId?: string): void {
  if (!tenant) return;
  const change = { tenant, serviceId };
  dispatch(change);
  const sender = channel ?? openChannel();
  try {
    sender?.postMessage(change);
  } catch {
    // Local subscribers have already refreshed.
  } finally {
    if (sender && sender !== channel) sender.close();
  }
}

/** Capture the initiating tenant for a browser mutation. */
export function useCatalogRateNotifier() {
  const user = useContext(SessionContext)?.data?.user;
  const tenant = user && 'tenant' in user && typeof user.tenant === 'string' ? user.tenant : undefined;
  return (serviceId?: string) => notifyCatalogRateChange(tenant, serviceId);
}
