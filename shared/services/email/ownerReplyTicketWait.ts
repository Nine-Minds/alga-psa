/**
 * A mailbox owner's reply can be fetched before the message it answers, so its ticket may be about
 * to appear. Such a reply is looked at again after these delays and then stays skipped: most
 * replies that match no ticket never will, and every look costs one fetch of the message.
 */
const TICKET_WAIT_DELAYS_MS = [30_000, 180_000];

/** Delay before the next look, or null when the reply has waited long enough. */
export function nextTicketWaitMs(waitsSoFar: number): number | null {
  return TICKET_WAIT_DELAYS_MS[waitsSoFar] ?? null;
}
