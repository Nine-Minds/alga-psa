/**
 * Pin reads of one object to the ETag it had when it was hashed, for code that
 * reads by key and does not take an ETag itself. The S3 bundle store checks the
 * pin on every GET made inside `withPinnedETag`.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { BundlePolicyError } from "../../extensions/bundles/verify";

const pins = new AsyncLocalStorage<{ key: string; eTag: string }>();

export function withPinnedETag<T>(key: string, eTag: string, run: () => Promise<T>): Promise<T> {
  return pins.run({ key, eTag }, run);
}

export function stagingObjectChanged(): BundlePolicyError {
  return new BundlePolicyError(409, "STAGING_OBJECT_CHANGED", "The uploaded bundle changed while it was being processed");
}

export function assertPinnedETag(key: string, eTag: string | undefined): void {
  const pin = pins.getStore();
  if (pin && pin.key === key && pin.eTag !== eTag) throw stagingObjectChanged();
}
