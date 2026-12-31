import {
  getClientContractLineSettingsAsync as fetchClientContractLineSettings,
  updateClientContractLineSettingsAsync as saveClientContractLineSettings,
} from './billingHelpers';

/**
 * Client-side dedupe for the billing-setup settings sections. Several sibling
 * components read the same client billing settings on mount, and server actions
 * run serially per browser, so concurrent identical reads share one in-flight
 * request. The entry is dropped as soon as it settles (no stale cache), and any
 * save invalidates it before and after so a read after a save always refetches.
 */
const inFlight = new Map<string, ReturnType<typeof fetchClientContractLineSettings>>();

export function getClientContractLineSettingsAsync(
  ...args: Parameters<typeof fetchClientContractLineSettings>
): ReturnType<typeof fetchClientContractLineSettings> {
  const key = String(args[0]);
  const existing = inFlight.get(key);
  if (existing) return existing;
  const promise = fetchClientContractLineSettings(...args);
  inFlight.set(key, promise);
  const clear = () => {
    if (inFlight.get(key) === promise) inFlight.delete(key);
  };
  promise.then(clear, clear);
  return promise;
}

export async function updateClientContractLineSettingsAsync(
  ...args: Parameters<typeof saveClientContractLineSettings>
): ReturnType<typeof saveClientContractLineSettings> {
  const key = String(args[0]);
  inFlight.delete(key);
  try {
    return await saveClientContractLineSettings(...args);
  } finally {
    inFlight.delete(key);
  }
}
