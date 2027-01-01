/**
 * Delays between the looks at a conversation reply whose files could not be saved, on the queue
 * path that has no artifact ledger. Together they outlast a storage outage of under two minutes.
 */
const CONVERSATION_FILE_WAIT_DELAYS_MS = [5_000, 15_000, 30_000, 60_000];

/** Delay before the next try, or null when none is left. */
export function nextConversationFileWaitMs(waitsSoFar: number): number | null {
  return CONVERSATION_FILE_WAIT_DELAYS_MS[waitsSoFar] ?? null;
}
