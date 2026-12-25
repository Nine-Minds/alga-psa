import type { MutableRefObject } from 'react';

/**
 * Billing-setup sections receive optional preloaded data from the
 * getClientBillingSetupBundle action. The preloaded value is used for the first
 * load only (the ref is cleared when consumed), so every later refresh refetches
 * and reflects saves. `undefined` means "not provided": fetch normally. (`null`
 * is a legitimate preloaded value, e.g. a client with no settings row.)
 */
export function consumeInitial<T>(
  ref: MutableRefObject<T | undefined>,
  fetcher: () => Promise<T>,
): Promise<T> {
  const initial = ref.current;
  if (initial !== undefined) {
    ref.current = undefined;
    return Promise.resolve(initial);
  }
  return fetcher();
}
