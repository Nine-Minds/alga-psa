/**
 * The longest a reply waits for the acknowledgment check, and when its provider request is
 * aborted. Below the 30 s durable inbox lease, because the durable path makes the call
 * inside the inbox transaction.
 */
export const INBOUND_REPLY_ACK_TIMEOUT_MS = 10_000;
