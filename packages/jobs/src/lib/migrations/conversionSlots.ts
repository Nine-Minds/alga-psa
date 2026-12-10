/**
 * How many conversions one host runs at once.
 *
 * A conversion thread may hold {@link CONVERSION_WORKER_MEMORY_LIMIT_MB} of
 * heap — the benchmark's incident shape peaked at 628 MB of RSS — and the
 * Temporal worker it runs in is limited to 2 CPU and 2 GiB while polling for up
 * to ten activities at a time (`MAX_CONCURRENT_ACTIVITIES`). Three imports
 * arriving together would therefore OOM-kill the worker and every unrelated job
 * on it, which is the failure this whole change exists to stop happening to a
 * web pod. The same arithmetic holds for a Community Edition server running the
 * handler under pg-boss.
 *
 * So the host converts one source at a time by default. A deployment with more
 * memory can raise it with `MIGRATION_CONVERSION_CONCURRENCY`; nothing lowers
 * it below one. The gate is per process, which is the thing the memory limit
 * belongs to: two worker replicas convert two sources, as their two memory
 * limits allow.
 *
 * A host that has no slot free does not queue inside its activity — that would
 * occupy one of those ten slots for hours and starve every other job — it hands
 * the job back for later, which is why the acquire is non-blocking.
 */
import { CONVERSION_WORKER_MEMORY_LIMIT_MB } from './conversionThresholds';

/** One conversion per host: two of them do not fit in the worker's 2 GiB. */
const DEFAULT_MAX_CONCURRENT_CONVERSIONS = 1;

/** How long a host that is already converting waits before looking again. */
export const CONVERSION_DEFER_MS = 5 * 60 * 1000;

/** Slots this process allows, from the environment, never below one. */
export function maxConcurrentConversions(): number {
  const configured = Number.parseInt(process.env.MIGRATION_CONVERSION_CONCURRENCY ?? '', 10);
  return Number.isSafeInteger(configured) && configured > 0
    ? configured
    : DEFAULT_MAX_CONCURRENT_CONVERSIONS;
}

/** Heap this process would allow conversions to hold at once, in MB. */
export function conversionMemoryBudgetMb(): number {
  return maxConcurrentConversions() * CONVERSION_WORKER_MEMORY_LIMIT_MB;
}

let active = 0;

/**
 * Take a conversion slot, or `null` when this host is already at its limit.
 *
 * The returned function releases the slot and is safe to call more than once,
 * so a caller can release it in a `finally` without tracking whether it already
 * has.
 */
export function tryAcquireConversionSlot(): (() => void) | null {
  if (active >= maxConcurrentConversions()) return null;
  active += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    active -= 1;
  };
}

/** Conversions this process is running right now; for logs and tests. */
export function activeConversions(): number {
  return active;
}
