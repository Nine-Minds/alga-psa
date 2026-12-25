import { tenantDb } from '@alga-psa/db';
import { formatCallNumber, normalizeToE164 } from '../lib/phoneNumbers';
import type {
  CallMatchResult,
  IncomingCallCandidate,
  IncomingCallClient,
  IncomingCallContact,
  IncomingCallInteraction,
  IncomingCallMessage,
  IncomingCallTicket,
} from '../types';

/**
 * The incoming-call card's data path, shared by every provider: a PBX event for
 * a mapped extension becomes one realtime message on that agent's channel.
 *
 * Two rules shape it. The caller's context is only looked up on the ring (the
 * card needs it before the agent answers), and nothing goes into the broadcast
 * that the agent could not open for themselves — a card is not a way around
 * their client access.
 */

const OPEN_TICKET_LIMIT = 5;
const RECENT_INTERACTION_LIMIT = 3;
const CANDIDATE_LIMIT = 6;

/** Provider-neutral ring/connect/end event. Adapters map their payload onto this. */
export interface IncomingCallEventInput {
  kind: 'ringing' | 'connected' | 'ended';
  /** Canonical provider key: '3cx', 'yeastar', … */
  provider: string;
  /** Extension the call is on. */
  dn: string;
  participantId: string;
  callId: string;
  partyCallerId?: string | null;
  partyCallerName?: string | null;
  /** The PBX allows the API to answer on this extension. */
  directControl?: boolean;
  at: string;
}

/** Data access the ringing payload needs; swapped for fakes in tests. */
export interface IncomingCallLookups {
  matchCallParty: (phoneNumber: string | null | undefined) => Promise<CallMatchResult>;
  loadContact: (contactId: string) => Promise<(IncomingCallContact & { clientId: string | null }) | null>;
  loadClient: (clientId: string) => Promise<IncomingCallClient | null>;
  loadOpenTickets: (scope: { contactId: string } | { clientId: string }) => Promise<IncomingCallTicket[]>;
  loadRecentInteractions: (contactId: string) => Promise<IncomingCallInteraction[]>;
  /** Named parties sharing an ambiguous number, for the agent to pick from. */
  loadCandidates: (candidates: CallMatchResult['candidates']) => Promise<IncomingCallCandidate[]>;
  /**
   * Whether this agent may see records of that client. The card is built for
   * one named user, so access is decided once, here, not per surface.
   */
  canSeeClient: (clientId: string | null) => Promise<boolean>;
}

export interface CreateIncomingCallLookupsParams {
  knex: any;
  tenantId: string;
  defaultCountryCode: string | null;
  matchCallParty: (input: {
    knex: any;
    tenantId: string;
    phoneNumber: string | null | undefined;
    defaultCountryCode?: string | null;
  }) => Promise<CallMatchResult>;
  /**
   * Clients this agent may read, or null when their rules do not restrict by
   * client. Resolved by the caller (resolveReadableScope) so this package stays
   * free of a static authorization dependency.
   */
  readableClientIds?: readonly string[] | null;
  /** Boards whose tickets this agent may read, or null when unrestricted. */
  narrowHistory?: (query: any, resourceType: 'ticket' | 'interaction') => void;
  readableBoardIds?: readonly string[] | null;
}

export function createIncomingCallLookups(params: CreateIncomingCallLookupsParams): IncomingCallLookups {
  const { knex, tenantId, defaultCountryCode } = params;
  const db = tenantDb(knex, tenantId);
  const readableClientIds = params.readableClientIds ?? null;
  const readableBoardIds = params.readableBoardIds ?? null;

  const canSeeClient = async (clientId: string | null): Promise<boolean> => {
    if (readableClientIds === null) return true;
    // A record with no client is nobody's to hide; an unreadable client is.
    return clientId === null ? true : readableClientIds.includes(clientId);
  };

  return {
    matchCallParty: (phoneNumber) =>
      params.matchCallParty({ knex, tenantId, phoneNumber, defaultCountryCode }),

    canSeeClient,

    loadContact: async (contactId) => {
      const row = await db.table('contacts')
        .where({ contact_name_id: contactId })
        .first('contact_name_id', 'full_name', 'email', 'client_id');
      if (!row) return null;
      if (!(await canSeeClient(row.client_id ?? null))) return null;
      const phone = await db.table('contact_phone_numbers')
        .where({ contact_name_id: contactId })
        .orderBy([{ column: 'is_default', order: 'desc' }, { column: 'display_order', order: 'asc' }])
        .first('phone_number');
      return {
        id: row.contact_name_id,
        name: row.full_name ?? '',
        email: row.email ?? null,
        phone: phone?.phone_number ?? null,
        clientId: row.client_id ?? null,
      };
    },

    loadClient: async (clientId) => {
      if (!(await canSeeClient(clientId))) return null;
      const row = await db.table('clients')
        .where({ client_id: clientId })
        .first('client_id', 'client_name');
      return row ? { id: row.client_id, name: row.client_name ?? '' } : null;
    },

    loadOpenTickets: async (scope) => {
      const query = db.table('tickets as t');
      params.narrowHistory?.(query, 'ticket');
      db.tenantJoin(query, 'statuses as s', 't.status_id', 's.status_id');
      query
        .where('contactId' in scope ? { 't.contact_name_id': scope.contactId } : { 't.client_id': scope.clientId })
        .where('s.is_closed', false);
      // Board-narrowed agents must not learn about tickets on a board they
      // cannot open, even as a line on the card.
      if (readableBoardIds !== null) {
        query.whereIn('t.board_id', [...readableBoardIds]);
      }
      if (readableClientIds !== null) {
        query.whereIn('t.client_id', [...readableClientIds]);
      }
      const rows: Array<{ ticket_id: string; ticket_number: string; title: string; status_name: string | null }> =
        await query
          .orderBy('t.updated_at', 'desc')
          .limit(OPEN_TICKET_LIMIT)
          .select('t.ticket_id', 't.ticket_number', 't.title', 's.name as status_name');
      return rows.map((row) => ({
        id: row.ticket_id,
        number: row.ticket_number,
        title: row.title,
        status: row.status_name ?? null,
      }));
    },

    loadRecentInteractions: async (contactId) => {
      const query = db.table('interactions as i');
      params.narrowHistory?.(query, 'interaction');
      db.tenantJoin(query, 'interaction_types as it', 'i.type_id', 'it.type_id', { type: 'left' });
      db.tenantJoin(query, 'system_interaction_types as sit', 'i.type_id', 'sit.type_id', { type: 'left' });
      query.where('i.contact_name_id', contactId);
      if (readableClientIds !== null) {
        query.whereIn('i.client_id', [...readableClientIds]);
      }
      const rows: Array<{ interaction_id: string; title: string | null; interaction_date: string | Date; system_type_id?: string; type_name: string | null }> =
        await query
          .orderBy('i.interaction_date', 'desc')
          .limit(RECENT_INTERACTION_LIMIT)
          .select(
            'i.interaction_id',
            'i.title',
            'sit.type_id as system_type_id',
            'i.interaction_date',
            knex.raw('COALESCE(it.type_name, sit.type_name) as type_name'),
          );
      return rows.map((row) => ({
        id: row.interaction_id,
        type: row.type_name ?? null,
        ...(row.system_type_id && { isSystemType: true }),
        title: row.title ?? '',
        date: row.interaction_date instanceof Date ? row.interaction_date.toISOString() : String(row.interaction_date),
      }));
    },

    loadCandidates: async (candidates) => {
      const named: IncomingCallCandidate[] = [];
      for (const candidate of candidates.slice(0, CANDIDATE_LIMIT)) {
        let clientId = candidate.clientId ?? null;
        let contactName = candidate.contactName ?? null;
        if (candidate.contactId) {
          const row = await db.table('contacts')
            .where({ contact_name_id: candidate.contactId })
            .first('full_name', 'client_id');
          if (!row) continue;
          contactName = row.full_name ?? contactName;
          clientId = clientId ?? row.client_id ?? null;
        }
        // Dropped, not redacted: offering a name the agent cannot open tells
        // them who the caller is by the back door.
        if (!(await canSeeClient(clientId))) continue;
        let clientName = candidate.clientName ?? null;
        if (!clientName && clientId) {
          const row = await db.table('clients').where({ client_id: clientId }).first('client_name');
          clientName = row?.client_name ?? null;
        }
        named.push({
          contactId: candidate.contactId ?? null,
          contactName,
          clientId,
          clientName,
        });
      }
      return named;
    },
  };
}

/**
 * Why the quick call screen has no party yet — which is not one answer:
 *
 * - `restricted`: somebody was named and this agent may not open them.
 * - `clientless`: the caller is known, but their contact record carries no
 *   client, so there is nothing to log the call against until one is chosen.
 * - `unidentified`: the number matched nobody (or more than one).
 */
export type QuickCallPartyOutcome = 'resolved' | 'restricted' | 'clientless' | 'unidentified';

/** Who the quick call screen is about: resolved, or nobody it may name. */
export interface QuickCallParty {
  contact: (IncomingCallContact & { clientId: string | null }) | null;
  client: IncomingCallClient | null;
  outcome: QuickCallPartyOutcome;
}

/**
 * The party the quick call screen prefills, for the card's handover and for the
 * softphone link alike.
 *
 * An explicitly named party beats the number match. "Not this person?" exists
 * for exactly the number that resolves to the wrong caller, and the card hands
 * the correction over in the link — so letting the match win there would file
 * the ticket, the interaction and the time on the party the agent just rejected.
 * A handover that names somebody unreadable (or nobody) resolves to nothing
 * rather than silently falling back to the match: the screen then asks who is
 * calling. Both ids go through the same scoped lookups as the match, so this
 * can still only name a party the agent could open for themselves.
 *
 * It also reports *why* it named nobody. A contact with no client of their own
 * is read perfectly well — the card shows them — and telling that technician
 * they have no access to the caller in front of them would be untrue, so the
 * two are separate outcomes and the screen says the right one.
 */
export async function resolveQuickCallParty(input: {
  lookups: Pick<IncomingCallLookups, 'loadContact' | 'loadClient'>;
  match: Pick<CallMatchResult, 'status' | 'contactId' | 'clientId'>;
  explicitContactId?: string | null;
  explicitClientId?: string | null;
}): Promise<QuickCallParty> {
  const { lookups, match } = input;
  const named = Boolean(input.explicitContactId || input.explicitClientId);

  let contact: (IncomingCallContact & { clientId: string | null }) | null = null;
  let clientId: string | null = null;
  // Set when a record was named and the scoped lookups would not give it up:
  // absent and out of scope are one answer to the agent, and a different answer
  // from "there is nobody to name".
  let refused = false;
  if (input.explicitContactId) {
    contact = await lookups.loadContact(input.explicitContactId);
    if (!contact) refused = true;
    clientId = contact?.clientId ?? null;
  }
  // The contact's own client wins; a named one is what a contact with no client
  // of their own gets logged against once the technician picks it.
  if (!clientId && input.explicitClientId) {
    clientId = input.explicitClientId;
  }
  if (!named && match.status === 'matched') {
    if (match.contactId) {
      contact = await lookups.loadContact(match.contactId);
      if (!contact) refused = true;
    }
    clientId = contact?.clientId ?? match.clientId ?? null;
  }

  const client = clientId ? await lookups.loadClient(clientId) : null;
  if (client) return { contact, client, outcome: 'resolved' };
  // A caller whose client this agent may not see is not named at all.
  if (clientId) refused = true;
  if (refused) return { contact: null, client: null, outcome: 'restricted' };
  // Known caller, no client on their record: the screen keeps their name and
  // asks only for the client.
  if (contact) return { contact, client: null, outcome: 'clientless' };
  return { contact: null, client: null, outcome: 'unidentified' };
}

/**
 * Shapes the realtime message for one PBX event. Only `ringing` looks anything
 * up: the card needs the caller's context before the agent answers, while
 * `connected` switches the card to its in-call state and `ended` to wrap-up,
 * both of which the card already has the payload for.
 */
export async function buildIncomingCallPayload(
  event: IncomingCallEventInput,
  lookups: IncomingCallLookups,
  defaultCountryCode: string | null,
): Promise<IncomingCallMessage> {
  const identity = {
    callId: event.callId,
    participantId: event.participantId,
    dn: event.dn,
    provider: event.provider,
  };
  if (event.kind !== 'ringing') {
    return { event: event.kind, call: identity };
  }
  const directControl = event.directControl === true;

  const raw = event.partyCallerId ?? null;
  const numberE164 = normalizeToE164(raw, { defaultCountryCode });
  const match = await lookups.matchCallParty(numberE164 ?? raw);

  let contact: IncomingCallContact | null = null;
  let clientId: string | null = match.clientId;
  if (match.status === 'matched' && match.contactId) {
    const loaded = await lookups.loadContact(match.contactId);
    if (loaded) {
      const { clientId: contactClientId, ...rest } = loaded;
      contact = rest;
      clientId = clientId ?? contactClientId;
    }
  }
  const client = match.status === 'matched' && clientId ? await lookups.loadClient(clientId) : null;

  const candidates = match.status === 'ambiguous' ? await lookups.loadCandidates(match.candidates) : [];

  // A number that matches somebody this agent may not see is neither named nor
  // treated as unknown: offering "Create contact" there would mint a duplicate
  // of a contact that already exists.
  const matchedButHidden =
    (match.status === 'matched' && !contact && !client) ||
    (match.status === 'ambiguous' && candidates.length === 0 && match.candidates.length > 0);

  let tickets: IncomingCallTicket[] = [];
  if (contact) {
    tickets = await lookups.loadOpenTickets({ contactId: contact.id });
  }
  if (tickets.length === 0 && client) {
    tickets = await lookups.loadOpenTickets({ clientId: client.id });
  }
  const interactions = contact ? await lookups.loadRecentInteractions(contact.id) : [];

  return {
    event: 'ringing',
    call: {
      ...identity,
      directControl,
      number: formatCallNumber(numberE164, raw),
      numberE164,
      callerName: matchedButHidden ? null : contact?.name || event.partyCallerName || null,
      matchStatus: matchedButHidden ? 'restricted' : match.status,
      contact,
      client,
      tickets,
      interactions,
      candidates,
      at: event.at,
    },
  };
}
