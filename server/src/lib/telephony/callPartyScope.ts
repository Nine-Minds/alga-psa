/**
 * Who a technician is allowed to say is on the phone (#alga-2026-0003510).
 *
 * The card, the quick call screen and the claim they open all take a contact
 * and a client id from a browser. The claim's party is the one that outlives
 * the request: ingestion files the journaled call — and its interaction — on it
 * with no acting user left to check, so an id that never passed a read check
 * would attribute a call to a client its technician cannot see. One narrowing
 * rule, asked by every one of those surfaces.
 */

import { resolveReadableScope } from '@alga-psa/authorization';
import { RequestLocalAuthorizationCache } from '@alga-psa/authorization/kernel';
import { matchCallParty } from '@alga-psa/telephony';
import { createIncomingCallLookups } from '@alga-psa/telephony/services/incomingCallPayload';

export interface AgentCallScope {
  /** Clients this agent may read, or null when their rules do not narrow by client. */
  clientIds: string[] | null;
  /** Boards whose tickets they may read, or null when unrestricted. */
  boardIds: string[] | null;
}

/** The clients and boards this agent may read, narrowed to the strictest set. */
export async function resolveAgentCallScope(
  knex: any,
  tenant: string,
  user: any,
  requestCache: RequestLocalAuthorizationCache = new RequestLocalAuthorizationCache(),
): Promise<AgentCallScope> {
  const scope = await resolveReadableScope(knex, {
    tenant,
    user,
    clientResources: ['contact', 'client', 'ticket', 'interaction'],
    boardResource: 'ticket',
    requestCache,
  });
  const sets = Object.values(scope.clientIdsByResource).filter((ids): ids is string[] => ids !== null);
  const clientIds = sets.length === 0
    ? null
    : sets.reduce((narrowest, ids) => (ids.length < narrowest.length ? ids : narrowest), sets[0]);
  return { clientIds, boardIds: scope.boardIds };
}

/**
 * The party a call record may carry, or null when the agent may not name it.
 *
 * A contact brings its own client, so the pair is resolved rather than trusted:
 * a contact id with somebody else's client id cannot smuggle that client onto
 * the call. No ids at all is not a refusal — a call with no known party is
 * ordinary.
 */
export async function authorizeCallParty(input: {
  knex: any;
  tenant: string;
  user: any;
  contactId?: string | null;
  clientId?: string | null;
}): Promise<{ contactId: string | null; clientId: string | null } | null> {
  if (!input.contactId && !input.clientId) {
    return { contactId: null, clientId: null };
  }
  const scope = await resolveAgentCallScope(input.knex, input.tenant, input.user);
  const lookups = createIncomingCallLookups({
    knex: input.knex,
    tenantId: input.tenant,
    // Only the two record reads below are used here; no number is matched.
    defaultCountryCode: null,
    matchCallParty,
    readableClientIds: scope.clientIds,
    readableBoardIds: scope.boardIds,
  });

  let contactId: string | null = null;
  let clientId = input.clientId ?? null;
  if (input.contactId) {
    const contact = await lookups.loadContact(input.contactId);
    // Absent and unreadable are the same answer: this agent may not name it.
    if (!contact) return null;
    contactId = contact.id;
    // The contact's own client, not the one the browser sent alongside it: a
    // mixed pair would file the call under a client that has nothing to do
    // with the person on the phone.
    clientId = contact.clientId ?? clientId;
  }
  if (clientId && !(await lookups.loadClient(clientId))) return null;
  return { contactId, clientId };
}
