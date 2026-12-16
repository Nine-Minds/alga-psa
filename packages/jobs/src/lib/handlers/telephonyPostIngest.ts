export interface TelephonyIngestOutcomeLike {
  status: string;
  callRecordId?: string;
  matchStatus?: string;
  created?: boolean;
  finalized?: boolean;
}

export interface TelephonyAutoTicketTailDeps {
  /** Providers delivering successive elements retry under the ticket row lock. */
  retryMatched?: boolean;
  /** Per-tenant auto-ticket policy for the ingested call's provider. */
  getAutoCreateTickets: () => Promise<boolean>;
  /** Tenant default board + open status for a new ticket. */
  getTicketDefaults: () => Promise<{ boardId: string | null; statusId: string | null }>;
  /** Default priority for the resolved board. */
  getPriorityForBoard: (boardId: string) => Promise<string | null>;
}

/**
 * Auto-ticket tail shared by the Teams call-notification handler and the 3CX
 * canonical-call handler. Zoom can complete a match in a later element or
 * retry after ingestion committed but ticket creation failed.
 */
export async function runTelephonyAutoTicketTail(
  tenantId: string,
  outcome: TelephonyIngestOutcomeLike,
  deps: TelephonyAutoTicketTailDeps,
): Promise<void> {
  if ((!deps.retryMatched && !outcome.created && !outcome.finalized) || outcome.matchStatus !== 'matched' || !outcome.callRecordId) {
    return;
  }

  const autoCreateTickets = await deps.getAutoCreateTickets();
  if (!autoCreateTickets) {
    return;
  }

  const defaults = await deps.getTicketDefaults();
  const priorityId = defaults.boardId ? await deps.getPriorityForBoard(defaults.boardId) : null;

  const { autoCreateTicketForCall } = await import('@alga-psa/telephony');
  await autoCreateTicketForCall({
    tenantId,
    callRecordId: outcome.callRecordId,
    defaults: { boardId: defaults.boardId, statusId: defaults.statusId, priorityId },
  });
}
