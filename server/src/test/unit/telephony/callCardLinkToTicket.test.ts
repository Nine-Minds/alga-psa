/**
 * "Log this call on that ticket", from the card (#alga-2026-0003510).
 *
 * The card's search offers any ticket this agent may read, which is more than
 * the tickets of the client the call is attributed to. Once the hangup has
 * journaled the call, its interaction belongs to that client — so linking it
 * onto another client's ticket would leave the interaction hanging on a ticket
 * its own client cannot reach, and hide the call from everyone who can open
 * that ticket. The call list's own link path has refused exactly this for as
 * long as it has existed; the card must refuse it too, and before it writes.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const TENANT = 'tenant-1';
const USER_ID = 'user-1';

const state = vi.hoisted(() => ({
  /** The ticket the agent chose, as the authorization path reports it. */
  ticket: { ticket_id: 'ticket-1', ticket_number: 'T-1', client_id: 'client-1', contact_name_id: 'contact-1' } as any,
  /** The journaled call this claim belongs to, or null before the hangup lands. */
  record: null as null | { call_record_id: string; matched_client_id: string | null },
  claimsOpened: [] as any[],
  settled: [] as any[],
  attached: [] as any[],
  comments: [] as any[],
  recordQueries: [] as any[],
  /** `resource:action` pairs this agent does not hold. */
  denied: [] as string[],
  /** Every record-level authorization the action asked for. */
  authorized: [] as Array<{ ticketId: string; action: string }>,
  /** A Zoom call's number matches a client other than the ticket's. */
  numberConflicts: false,
  /** The call or its ticket changed clients after the first check. */
  attachRefused: false,
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: vi.fn(async () => ({ knex: {} as any, tenant: TENANT })),
  tenantDb: () => ({ table: () => ({ where: () => ({ first: async () => null }) }) }),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth:
    (fn: any) =>
    (...args: any[]) =>
      fn({ user_id: USER_ID, user_type: 'internal' }, { tenant: TENANT }, ...args),
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(
    async (_user: any, resource: string, action: string) => !state.denied.includes(`${resource}:${action}`),
  ),
}));

vi.mock('@alga-psa/core/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('@alga-psa/authorization/kernel', () => ({ RequestLocalAuthorizationCache: class {} }));

vi.mock('@alga-psa/authorization/ticketRecordAuthorization', () => ({
  authorizeTicketRecordAccess: vi.fn(async (input: any) => {
    state.authorized.push({ ticketId: input.ticketId, action: input.action });
    return state.ticket;
  }),
}));

vi.mock('@alga-psa/telephony/services/incomingCallPayload', () => ({
  createIncomingCallLookups: vi.fn(() => ({})),
}));

vi.mock('@alga-psa/telephony/lib/phoneNumbers', () => ({
  normalizeToE164: (value: string) => value,
}));

vi.mock('@/lib/telephony/callPartyScope', () => ({
  resolveAgentCallScope: vi.fn(async () => ({ clientIds: null, boardIds: null })),
  authorizeCallParty: vi.fn(async (input: any) => ({
    contactId: input.contactId ?? null,
    clientId: input.clientId ?? null,
  })),
}));

vi.mock('@alga-psa/telephony', () => ({
  MANUAL_CALL_PROVIDER: 'manual',
  matchCallParty: vi.fn(async () => ({ status: 'unmatched', contactId: null, clientId: null, candidates: [] })),
  resolveTenantPhoneCountryCode: vi.fn(async () => 'US'),
  claimClientConflictsWithNumber: vi.fn(async () => state.numberConflicts),
  findCallRecordForClaim: vi.fn(async (input: any) => {
    state.recordQueries.push(input.claim);
    return state.record;
  }),
  openCallTicketClaim: vi.fn(async (input: any) => {
    state.claimsOpened.push(input);
    return { claim_id: 'claim-1', ticket_id: null, ...input };
  }),
  settleCallTicketClaim: vi.fn(async (input: any) => {
    state.settled.push(input);
  }),
  attachClaimTicketToCall: vi.fn(async (input: any) => {
    state.attached.push(input);
    return { wonRace: !state.attachRefused, ticketId: input.ticketId,
      ...(state.attachRefused && { refused: 'client_mismatch' }) };
  }),
}));

vi.mock('@alga-psa/clients/actions/contact-actions/contactActions', () => ({
  getContactByContactNameId: vi.fn(async () => null),
  updateContact: vi.fn(async () => ({})),
}));

vi.mock('@alga-psa/tickets/actions/optimizedTicketActions', () => ({
  addTicketCommentWithCache: vi.fn(async (ticketId: string, note: string) => {
    state.comments.push([ticketId, note]);
    return { comment_id: 'comment-1' };
  }),
}));

import { linkCallToTicket } from '@/lib/actions/callCardActions';

const RING_AT = '2026-12-11T09:00:00.000Z';

function link(overrides: Record<string, unknown> = {}) {
  return {
    ticketId: 'ticket-1',
    provider: 'yeastar',
    callId: 'call-9',
    numberE164: '+15551234567',
    ringAt: RING_AT,
    notes: 'They asked about the printer.',
    ...overrides,
  } as any;
}

beforeEach(() => {
  state.ticket = {
    ticket_id: 'ticket-1',
    ticket_number: 'T-1',
    client_id: 'client-1',
    contact_name_id: 'contact-1',
  };
  state.record = null;
  state.claimsOpened = [];
  state.settled = [];
  state.attached = [];
  state.comments = [];
  state.recordQueries = [];
  state.denied = [];
  state.authorized = [];
  state.numberConflicts = false;
  state.attachRefused = false;
  vi.clearAllMocks();
});

describe('linkCallToTicket', () => {
  it('asks for the right to change the ticket, not just to read it', async () => {
    state.record = { call_record_id: 'record-1', matched_client_id: 'client-1' };

    await expect(linkCallToTicket(link())).resolves.toMatchObject({ success: true });

    // The two writes a link makes — the call's ticket_id and its interaction's —
    // are the ones the call list's own link path demands `ticket:update` for.
    expect(state.authorized).toEqual([{ ticketId: 'ticket-1', action: 'update' }]);
  });

  it('refuses an agent who may read tickets but not change them, and writes nothing', async () => {
    state.record = { call_record_id: 'record-1', matched_client_id: 'client-1' };
    state.denied = ['ticket:update'];

    const result = await linkCallToTicket(link());

    expect(result).toMatchObject({
      success: false,
      messageKey: 'msp/core:telephony.incomingCall.errors.noTicketUpdatePermission',
    });
    // Refused before the record is even read: no claim, no re-pointed
    // interaction, no comment on somebody else's ticket.
    expect(state.authorized).toHaveLength(0);
    expect(state.claimsOpened).toHaveLength(0);
    expect(state.settled).toHaveLength(0);
    expect(state.attached).toHaveLength(0);
    expect(state.comments).toHaveLength(0);
  });

  it('refuses a ticket of another client once the call is journaled, and writes nothing', async () => {
    state.record = { call_record_id: 'record-1', matched_client_id: 'client-A' };
    state.ticket = { ...state.ticket, client_id: 'client-B' };

    const result = await linkCallToTicket(link());

    expect(result).toMatchObject({
      success: false,
      messageKey: 'msp/core:telephony.incomingCall.errors.ticketOtherClient',
    });
    // Refused before anything is written: no claim to carry the wrong party
    // into ingestion, no re-pointed interaction, and the notes stay on the card
    // for the agent rather than landing somewhere they do not belong.
    expect(state.claimsOpened).toHaveLength(0);
    expect(state.settled).toHaveLength(0);
    expect(state.attached).toHaveLength(0);
    expect(state.comments).toHaveLength(0);
  });

  it('refuses a ticket of another client before a Zoom call is journaled', async () => {
    state.numberConflicts = true;
    expect(await linkCallToTicket(link({ provider: 'zoom-phone' }))).toMatchObject({
      success: false, messageKey: 'msp/core:telephony.incomingCall.errors.ticketOtherClient',
    });
    expect(state.claimsOpened).toHaveLength(0);
    expect(state.comments).toHaveLength(0);
  });

  it('reports a client change that lands between the check and the link', async () => {
    state.record = { call_record_id: 'record-1', matched_client_id: 'client-1' };
    state.attachRefused = true;
    expect(await linkCallToTicket(link({ provider: 'zoom-phone' }))).toMatchObject({
      success: false, messageKey: 'msp/core:telephony.incomingCall.errors.ticketOtherClient',
    });
    expect(state.comments).toHaveLength(0);
  });

  it('links the call when the journaled call and the ticket share a client', async () => {
    state.record = { call_record_id: 'record-1', matched_client_id: 'client-1' };

    const result = await linkCallToTicket(link());

    expect(result).toMatchObject({ success: true, claimId: 'claim-1' });
    expect(state.settled[0]).toMatchObject({ claimId: 'claim-1', ticketId: 'ticket-1' });
    expect(state.attached[0]).toMatchObject({ callRecordId: 'record-1', ticketId: 'ticket-1' });
    expect(state.comments).toEqual([['ticket-1', 'They asked about the printer.']]);
  });

  it('links a call whose journaled row is attributed to nobody', async () => {
    // An unknown caller: there is no attribution to contradict, and the link is
    // what gives the call one.
    state.record = { call_record_id: 'record-1', matched_client_id: null };
    state.ticket = { ...state.ticket, client_id: 'client-B' };

    await expect(linkCallToTicket(link())).resolves.toMatchObject({ success: true });
    expect(state.attached[0]).toMatchObject({ ticketId: 'ticket-1' });
  });

  it('links a call the hangup has not journaled yet, with the ticket as its party', async () => {
    const result = await linkCallToTicket(link());

    expect(result).toMatchObject({ success: true });
    // Nothing to re-point: the claim is what carries the ticket (and its
    // client) into ingestion when the call is finally journaled.
    expect(state.attached).toHaveLength(0);
    expect(state.claimsOpened[0]).toMatchObject({ clientId: 'client-1', contactId: 'contact-1' });
  });

  it('looks for the journaled call with the facts its claim will carry', async () => {
    await linkCallToTicket(link());

    // The row the refusal is decided on and the row the ticket is stamped on
    // are one row, because one lookup answers both.
    expect(state.recordQueries).toHaveLength(1);
    expect(state.recordQueries[0]).toMatchObject({
      provider: 'yeastar',
      provider_call_id: 'call-9',
      phone_number_e164: '+15551234567',
      ring_at: RING_AT,
    });
    expect(state.claimsOpened[0]).toMatchObject({
      provider: 'yeastar',
      providerCallId: 'call-9',
      phoneNumberE164: '+15551234567',
      ringAt: RING_AT,
    });
  });

  it('claims as the softphone link does when the card has no provider', async () => {
    await linkCallToTicket(link({ provider: '' }));

    expect(state.claimsOpened[0]).toMatchObject({ provider: 'manual' });
    expect(state.recordQueries[0]).toMatchObject({ provider: 'manual' });
  });
});
