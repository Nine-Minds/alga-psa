export interface TelephonyIngestOutcomeLike {
  status: string;
  callRecordId?: string;
  matchStatus?: string;
  created?: boolean;
  finalized?: boolean;
}

/**
 * Which kinds of call the automatic ticket is for.
 *
 * `null` is "every matched call" — what the auto-ticket toggle has always
 * meant — so a tenant that never touches the new checkboxes behaves exactly as
 * before. An empty array is the deliberate "none".
 */
export const AUTO_TICKET_CALL_KINDS = ['answered_incoming', 'missed', 'outgoing'] as const;
export type AutoTicketCallKind = (typeof AUTO_TICKET_CALL_KINDS)[number];

export interface TelephonyAutoTicketTailDeps {
  /** Providers delivering successive elements retry under the ticket row lock. */
  retryMatched?: boolean;
  /** Per-tenant auto-ticket policy for the ingested call's provider. */
  getAutoCreateTickets: () => Promise<boolean>;
  /** Per-provider call-kind policy; null (or absent) means every matched call. */
  getAutoTicketCallKinds?: () => Promise<readonly string[] | null>;
  /** Tenant default board + open status for a new ticket. */
  getTicketDefaults: () => Promise<{ boardId: string | null; statusId: string | null }>;
  /** Default priority for the resolved board. */
  getPriorityForBoard: (boardId: string) => Promise<string | null>;
}

/** The canonical direction, read as the kind of call an admin ticks a box for. */
export function autoTicketCallKind(direction: string | null | undefined): AutoTicketCallKind {
  if (direction === 'outbound') return 'outgoing';
  if (direction === 'missed') return 'missed';
  return 'answered_incoming';
}

/** Whether the policy wants a ticket for this kind of call. */
export function autoTicketPolicyAllows(
  kinds: readonly string[] | null | undefined,
  direction: string | null | undefined,
): boolean {
  if (kinds === null || kinds === undefined) return true;
  return kinds.includes(autoTicketCallKind(direction));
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
  /** The ingested call's direction, for the per-kind policy. */
  direction?: string | null,
): Promise<void> {
  if ((!deps.retryMatched && !outcome.created && !outcome.finalized) || outcome.matchStatus !== 'matched' || !outcome.callRecordId) {
    return;
  }

  const autoCreateTickets = await deps.getAutoCreateTickets();
  if (!autoCreateTickets) {
    return;
  }

  if (deps.getAutoTicketCallKinds) {
    const kinds = await deps.getAutoTicketCallKinds();
    if (!autoTicketPolicyAllows(kinds, direction)) {
      return;
    }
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
