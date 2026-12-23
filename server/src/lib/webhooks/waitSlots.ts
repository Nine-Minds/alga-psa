/**
 * Spreads the waiting deliveries of one webhook over its token refill rate, so they do not all wake
 * together and get refused again. State is per process: several instances cost a few extra refusals.
 */
const lastSlots = new Map<string, number>();

/** Synchronous on purpose: concurrent refusals in one process can never take the same slot. */
export function reserveWaitSlot(
  key: string,
  options: { earliestAt: number; latestAt: number; intervalMs: number },
): number {
  const now = Date.now();
  for (const [otherKey, lastSlot] of lastSlots) {
    if (lastSlot < now) lastSlots.delete(otherKey);
  }

  const lastSlot = lastSlots.get(key);
  const slot = lastSlot === undefined
    ? options.earliestAt
    : Math.max(options.earliestAt, lastSlot + options.intervalMs);
  // Past the limit nothing is reserved, so an oversized backlog does not push later events back.
  if (slot > options.latestAt) return options.latestAt;

  lastSlots.set(key, slot);
  return slot;
}

/** For tests. */
export function resetWaitSlots(): void {
  lastSlots.clear();
}
