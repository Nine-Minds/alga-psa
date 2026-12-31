import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The incoming-call card's data path. Two things are load-bearing here: the
 * ring is the only event that looks anything up, and nothing the ringing agent
 * could not open for themselves may reach the broadcast.
 */
type FakeBuilder = {
  calls: Array<[string, unknown[]]>;
  rows: unknown[];
  [method: string]: any;
};

const mocks = vi.hoisted(() => {
  const tables = new Map<string, unknown[]>();
  const builders: FakeBuilder[] = [];
  const makeBuilder = (name: string): FakeBuilder => {
    const builder: FakeBuilder = { calls: [], rows: tables.get(name) ?? [] };
    for (const method of ['where', 'whereIn', 'orderBy', 'limit', 'select', 'distinct']) {
      builder[method] = (...args: unknown[]) => {
        builder.calls.push([method, args]);
        return builder;
      };
    }
    builder.first = async (...args: unknown[]) => {
      builder.calls.push(['first', args]);
      return builder.rows[0] ?? null;
    };
    builder.then = (resolve: (rows: unknown[]) => unknown, reject?: (error: unknown) => unknown) =>
      Promise.resolve(builder.rows).then(resolve, reject);
    builders.push(builder);
    return builder;
  };
  return {
    tables,
    builders,
    tenantJoin: vi.fn(),
    tenantDb: vi.fn((_knex: unknown, _tenant: string) => ({
      table: (expression: string) => makeBuilder(expression.split(' ')[0]),
      tenantJoin: (...args: unknown[]) => (mocks.tenantJoin as any)(...args),
    })),
    knex: { raw: vi.fn((sql: string) => ({ sql })) },
    matchCallParty: vi.fn(),
  };
});

vi.mock('@alga-psa/db', () => ({
  tenantDb: mocks.tenantDb,
}));

import {
  buildIncomingCallPayload,
  createIncomingCallLookups,
  resolveQuickCallParty,
  type IncomingCallLookups,
} from './incomingCallPayload';

const ringing = {
  kind: 'ringing' as const,
  provider: '3cx',
  dn: '101',
  participantId: 'p-1',
  callId: 'call-1',
  partyCallerId: '5551234567',
  partyCallerName: 'PBX Name',
  at: '2026-09-15T10:00:00.000Z',
};

const unmatched = { status: 'unmatched', contactId: null, clientId: null, candidates: [] };

function fakeLookups(overrides: Partial<IncomingCallLookups> = {}): IncomingCallLookups {
  return {
    matchCallParty: vi.fn(async () => unmatched as any),
    loadContact: vi.fn(async () => null),
    loadClient: vi.fn(async () => null),
    loadOpenTickets: vi.fn(async () => []),
    loadRecentInteractions: vi.fn(async () => []),
    loadCandidates: vi.fn(async () => []),
    canSeeClient: vi.fn(async () => true),
    ...overrides,
  } as IncomingCallLookups;
}

function lookupsFor(params: Partial<Parameters<typeof createIncomingCallLookups>[0]> = {}) {
  return createIncomingCallLookups({
    knex: mocks.knex,
    tenantId: 'tenant-1',
    defaultCountryCode: 'US',
    matchCallParty: mocks.matchCallParty,
    ...params,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.tables.clear();
  mocks.builders.length = 0;
  mocks.matchCallParty.mockResolvedValue(unmatched);
});

describe('buildIncomingCallPayload', () => {
  it('T046: ringing with a known number publishes the matched contact and client', async () => {
    const lookups = fakeLookups({
      matchCallParty: vi.fn(async () => ({ status: 'matched', contactId: 'c-1', clientId: 'cl-1', candidates: [] }) as any),
      loadContact: vi.fn(async () => ({ id: 'c-1', name: 'Ada Lovelace', email: 'ada@example.com', phone: '+15551234567', clientId: 'cl-1' })),
      loadClient: vi.fn(async () => ({ id: 'cl-1', name: 'Analytical Engines' })),
    });

    const message = await buildIncomingCallPayload(ringing, lookups, 'US');

    expect(message.event).toBe('ringing');
    expect(message.call).toMatchObject({
      callId: 'call-1',
      participantId: 'p-1',
      dn: '101',
      provider: '3cx',
      numberE164: '+15551234567',
      callerName: 'Ada Lovelace',
      matchStatus: 'matched',
      contact: { id: 'c-1', name: 'Ada Lovelace', email: 'ada@example.com', phone: '+15551234567' },
      client: { id: 'cl-1', name: 'Analytical Engines' },
      at: ringing.at,
    });
    expect(lookups.matchCallParty).toHaveBeenCalledWith('+15551234567');
  });

  it('T047: ringing with an unknown number publishes an unmatched call carrying the number', async () => {
    const message = await buildIncomingCallPayload(ringing, fakeLookups(), 'US');

    expect(message.call).toMatchObject({
      numberE164: '+15551234567',
      matchStatus: 'unmatched',
      contact: null,
      client: null,
      tickets: [],
      interactions: [],
      candidates: [],
      callerName: 'PBX Name',
    });
    expect(message.call.number).toContain('555');
  });

  it('T048/T050: a contact match carries its open tickets and last interactions', async () => {
    const tickets = [{ id: 't-1', number: '1001', title: 'Printer', status: 'Open' }];
    const interactions = [{ id: 'i-1', type: 'Call', title: 'Follow-up', date: '2026-09-14T09:00:00.000Z' }];
    const lookups = fakeLookups({
      matchCallParty: vi.fn(async () => ({ status: 'matched', contactId: 'c-1', clientId: 'cl-1', candidates: [] }) as any),
      loadContact: vi.fn(async () => ({ id: 'c-1', name: 'Ada', email: null, phone: null, clientId: 'cl-1' })),
      loadClient: vi.fn(async () => ({ id: 'cl-1', name: 'AE' })),
      loadOpenTickets: vi.fn(async () => tickets),
      loadRecentInteractions: vi.fn(async () => interactions),
    });

    const message = await buildIncomingCallPayload(ringing, lookups, 'US');

    expect(lookups.loadOpenTickets).toHaveBeenCalledWith({ contactId: 'c-1' });
    expect(lookups.loadOpenTickets).toHaveBeenCalledTimes(1);
    expect(lookups.loadRecentInteractions).toHaveBeenCalledWith('c-1');
    expect(message.call.tickets).toEqual(tickets);
    expect(message.call.interactions).toEqual(interactions);
  });

  it('T049: a client-only match lists the client tickets and no interactions', async () => {
    const lookups = fakeLookups({
      matchCallParty: vi.fn(async () => ({ status: 'matched', contactId: null, clientId: 'cl-1', candidates: [] }) as any),
      loadClient: vi.fn(async () => ({ id: 'cl-1', name: 'AE' })),
      loadOpenTickets: vi.fn(async () => [{ id: 't-9', number: '1009', title: 'Router', status: 'New' }]),
    });

    const message = await buildIncomingCallPayload(ringing, lookups, 'US');

    expect(lookups.loadContact).not.toHaveBeenCalled();
    expect(lookups.loadOpenTickets).toHaveBeenCalledWith({ clientId: 'cl-1' });
    expect(lookups.loadRecentInteractions).not.toHaveBeenCalled();
    expect(message.call.contact).toBeNull();
    expect(message.call.tickets).toHaveLength(1);
  });

  it('falls back to client tickets when the contact has none open', async () => {
    const lookups = fakeLookups({
      matchCallParty: vi.fn(async () => ({ status: 'matched', contactId: 'c-1', clientId: 'cl-1', candidates: [] }) as any),
      loadContact: vi.fn(async () => ({ id: 'c-1', name: 'Ada', email: null, phone: null, clientId: 'cl-1' })),
      loadClient: vi.fn(async () => ({ id: 'cl-1', name: 'AE' })),
      loadOpenTickets: vi.fn(async (scope: any) => ('contactId' in scope ? [] : [{ id: 't-2', number: '1002', title: 'VPN', status: 'Open' }])),
    });

    const message = await buildIncomingCallPayload(ringing, lookups, 'US');

    expect(lookups.loadOpenTickets).toHaveBeenNthCalledWith(1, { contactId: 'c-1' });
    expect(lookups.loadOpenTickets).toHaveBeenNthCalledWith(2, { clientId: 'cl-1' });
    expect(message.call.tickets?.[0]?.id).toBe('t-2');
  });

  it('T052: connected and ended carry only the call identity and skip every lookup', async () => {
    const lookups = fakeLookups();
    for (const kind of ['connected', 'ended'] as const) {
      const message = await buildIncomingCallPayload({ ...ringing, kind }, lookups, 'US');
      expect(message).toEqual({
        event: kind,
        call: { callId: 'call-1', participantId: 'p-1', dn: '101', provider: '3cx' },
      });
    }
    expect(lookups.matchCallParty).not.toHaveBeenCalled();
    expect(lookups.loadContact).not.toHaveBeenCalled();
  });

  it('an ambiguous number ships the candidates for a human to pick from', async () => {
    const candidates = [
      { contactId: 'c-1', clientId: 'cl-1', source: 'contact_phone' as const },
      { contactId: 'c-2', clientId: 'cl-2', source: 'contact_phone' as const },
    ];
    const lookups = fakeLookups({
      matchCallParty: vi.fn(async () => ({ status: 'ambiguous', contactId: null, clientId: null, candidates }) as any),
      loadCandidates: vi.fn(async () => [
        { contactId: 'c-1', contactName: 'Ada', clientId: 'cl-1', clientName: 'AE' },
        { contactId: 'c-2', contactName: 'Grace', clientId: 'cl-2', clientName: 'Mark I' },
      ]),
    });

    const message = await buildIncomingCallPayload(ringing, lookups, 'US');

    expect(message.call.matchStatus).toBe('ambiguous');
    expect(message.call.candidates).toHaveLength(2);
    expect(lookups.loadCandidates).toHaveBeenCalledWith(candidates);
    // Never guess a contact for an ambiguous number.
    expect(message.call.contact).toBeNull();
  });

  it('a match the agent may not see is reported as restricted, not as an unknown caller', async () => {
    const lookups = fakeLookups({
      matchCallParty: vi.fn(async () => ({ status: 'matched', contactId: 'c-1', clientId: 'cl-1', candidates: [] }) as any),
      // The access-scoped lookups answer null for a client out of scope.
      loadContact: vi.fn(async () => null),
      loadClient: vi.fn(async () => null),
    });

    const message = await buildIncomingCallPayload(ringing, lookups, 'US');

    expect(message.call.matchStatus).toBe('restricted');
    expect(message.call.callerName).toBeNull();
    expect(message.call.number).toContain('555');
  });

  it('an ambiguous number whose candidates are all out of scope is restricted too', async () => {
    const lookups = fakeLookups({
      matchCallParty: vi.fn(async () => ({
        status: 'ambiguous',
        contactId: null,
        clientId: null,
        candidates: [{ contactId: 'c-1', clientId: 'cl-1', source: 'contact_phone' }],
      }) as any),
      loadCandidates: vi.fn(async () => []),
    });

    const message = await buildIncomingCallPayload(ringing, lookups, 'US');
    expect(message.call.matchStatus).toBe('restricted');
    expect(message.call.candidates).toEqual([]);
  });
});

describe('createIncomingCallLookups', () => {
  it('T048: open tickets exclude closed statuses, order by updated_at desc and cap at 5', async () => {
    mocks.tables.set('tickets', [
      { ticket_id: 't-1', ticket_number: '1001', title: 'One', status_name: 'Open' },
    ]);
    const lookups = lookupsFor();

    const tickets = await lookups.loadOpenTickets({ contactId: 'c-1' });

    expect(mocks.tenantDb).toHaveBeenCalledWith(mocks.knex, 'tenant-1');
    expect(tickets).toEqual([{ id: 't-1', number: '1001', title: 'One', status: 'Open' }]);
    const builder = mocks.builders.find((b) => b.calls.some(([m, args]) => m === 'limit' && args[0] === 5));
    expect(builder).toBeDefined();
    expect(builder!.calls).toContainEqual(['where', ['s.is_closed', false]]);
    expect(builder!.calls).toContainEqual(['where', [{ 't.contact_name_id': 'c-1' }]]);
    expect(builder!.calls).toContainEqual(['orderBy', ['t.updated_at', 'desc']]);
    expect(mocks.tenantJoin).toHaveBeenCalledWith(expect.anything(), 'statuses as s', 't.status_id', 's.status_id');
  });

  it('T050: recent interactions are the contact\'s last 3 by interaction_date with a type name', async () => {
    mocks.tables.set('interactions', [
      { interaction_id: 'i-1', title: 'Call', interaction_date: new Date('2026-09-14T09:00:00Z'), type_name: 'Phone' },
    ]);
    const lookups = lookupsFor();

    const interactions = await lookups.loadRecentInteractions('c-1');

    expect(interactions).toEqual([{ id: 'i-1', type: 'Phone', title: 'Call', date: '2026-09-14T09:00:00.000Z' }]);
    const builder = mocks.builders.find((b) => b.calls.some(([m, args]) => m === 'limit' && args[0] === 3));
    expect(builder!.calls).toContainEqual(['where', ['i.contact_name_id', 'c-1']]);
    expect(builder!.calls).toContainEqual(['orderBy', ['i.interaction_date', 'desc']]);
  });

  it('matchCallParty is scoped to the tenant with the default country', async () => {
    const lookups = lookupsFor({ defaultCountryCode: 'GB' });
    await lookups.matchCallParty('+441234567890');
    expect(mocks.matchCallParty).toHaveBeenCalledWith({
      knex: mocks.knex,
      tenantId: 'tenant-1',
      phoneNumber: '+441234567890',
      defaultCountryCode: 'GB',
    });
  });

  describe('the agent\'s own client access', () => {
    it('hides a contact whose client is out of scope, and names one in scope', async () => {
      mocks.tables.set('contacts', [{ contact_name_id: 'c-1', full_name: 'Ada', email: null, client_id: 'cl-hidden' }]);
      const restricted = lookupsFor({ readableClientIds: ['cl-mine'] });
      expect(await restricted.loadContact('c-1')).toBeNull();

      mocks.builders.length = 0;
      const allowed = lookupsFor({ readableClientIds: ['cl-hidden'] });
      expect(await allowed.loadContact('c-1')).toMatchObject({ id: 'c-1', clientId: 'cl-hidden' });
    });

    it('hides a client that is out of scope', async () => {
      mocks.tables.set('clients', [{ client_id: 'cl-hidden', client_name: 'Hidden' }]);
      expect(await lookupsFor({ readableClientIds: ['cl-mine'] }).loadClient('cl-hidden')).toBeNull();
      expect(await lookupsFor({ readableClientIds: null }).loadClient('cl-hidden')).toMatchObject({ id: 'cl-hidden' });
    });

    it('bounds the ticket query by the readable clients and boards', async () => {
      mocks.tables.set('tickets', []);
      const lookups = lookupsFor({ readableClientIds: ['cl-1'], readableBoardIds: ['b-1'] });
      await lookups.loadOpenTickets({ clientId: 'cl-1' });
      const builder = mocks.builders.find((b) => b.calls.some(([m]) => m === 'limit'))!;
      expect(builder.calls).toContainEqual(['whereIn', ['t.board_id', ['b-1']]]);
      expect(builder.calls).toContainEqual(['whereIn', ['t.client_id', ['cl-1']]]);
    });

    it('bounds the interaction query by the readable clients', async () => {
      mocks.tables.set('interactions', []);
      await lookupsFor({ readableClientIds: ['cl-1'] }).loadRecentInteractions('c-1');
      const builder = mocks.builders.find((b) => b.calls.some(([m]) => m === 'limit'))!;
      expect(builder.calls).toContainEqual(['whereIn', ['i.client_id', ['cl-1']]]);
    });

    it('drops an out-of-scope candidate rather than naming it', async () => {
      mocks.tables.set('contacts', [{ full_name: 'Ada', client_id: 'cl-hidden' }]);
      const lookups = lookupsFor({ readableClientIds: ['cl-mine'] });
      const named = await lookups.loadCandidates([
        { contactId: 'c-1', clientId: null, source: 'contact_phone' },
      ]);
      expect(named).toEqual([]);
    });

    it('leaves everything visible when the agent has no client restriction', async () => {
      const lookups = lookupsFor({ readableClientIds: null });
      expect(await lookups.canSeeClient('anything')).toBe(true);
    });

    it('treats a record with no client as nobody\'s to hide', async () => {
      const lookups = lookupsFor({ readableClientIds: ['cl-1'] });
      expect(await lookups.canSeeClient(null)).toBe(true);
      expect(await lookups.canSeeClient('cl-2')).toBe(false);
    });
  });
});

/**
 * The quick call screen's party. The number is a guess; the ids the card hands
 * over are the agent's answer, so they have to win — "Not this person?" is the
 * only reason the handover carries them at all.
 */
describe('resolveQuickCallParty', () => {
  const ada = { id: 'c-1', name: 'Ada Lovelace', email: null, phone: null, clientId: 'cl-1' };
  const grace = { id: 'c-2', name: 'Grace Hopper', email: null, phone: null, clientId: 'cl-2' };
  /** A contact with no client of their own: ordinary, and nobody's to hide. */
  const stranger = { id: 'c-3', name: 'Mary Somerville', email: null, phone: null, clientId: null };
  const clients: Record<string, { id: string; name: string }> = {
    'cl-1': { id: 'cl-1', name: 'Analytical Engines' },
    'cl-2': { id: 'cl-2', name: 'Harvard Mark I' },
  };

  function partyLookups(
    contacts: Record<string, typeof ada | typeof stranger>,
    readable = Object.keys(clients),
  ) {
    return {
      loadContact: vi.fn(async (id: string) => {
        const contact = contacts[id];
        if (!contact) return null;
        // As the real lookup does: a client-narrowed agent is not narrowed out
        // of a contact that has no client at all.
        return contact.clientId === null || readable.includes(contact.clientId) ? contact : null;
      }),
      loadClient: vi.fn(async (id: string) => (readable.includes(id) ? clients[id] ?? null : null)),
    } as unknown as IncomingCallLookups;
  }

  const matchedAda = { status: 'matched' as const, contactId: 'c-1', clientId: 'cl-1' };

  it('keeps the agent\'s correction when the number matched somebody else', async () => {
    const lookups = partyLookups({ 'c-1': ada, 'c-2': grace });

    const party = await resolveQuickCallParty({
      lookups,
      match: matchedAda,
      explicitContactId: 'c-2',
      explicitClientId: 'cl-2',
    });

    expect(party.contact?.id).toBe('c-2');
    expect(party.client).toEqual(clients['cl-2']);
    expect(lookups.loadContact).not.toHaveBeenCalledWith('c-1');
  });

  it('takes the named client when the handover names no contact', async () => {
    const party = await resolveQuickCallParty({
      lookups: partyLookups({ 'c-1': ada }),
      match: matchedAda,
      explicitClientId: 'cl-2',
    });

    expect(party.contact).toBeNull();
    expect(party.client).toEqual(clients['cl-2']);
  });

  it('falls back to the number match only when nobody was named', async () => {
    const party = await resolveQuickCallParty({
      lookups: partyLookups({ 'c-1': ada }),
      match: matchedAda,
    });

    expect(party.contact?.id).toBe('c-1');
    expect(party.client).toEqual(clients['cl-1']);
  });

  it('names nobody when the handover points at a party out of the agent\'s scope', async () => {
    // The match would have resolved: falling back to it here would show the
    // agent the very person they just said it was not.
    const party = await resolveQuickCallParty({
      lookups: partyLookups({ 'c-1': ada, 'c-2': grace }, ['cl-1']),
      match: matchedAda,
      explicitContactId: 'c-2',
      explicitClientId: 'cl-2',
    });

    expect(party).toEqual({ contact: null, client: null, outcome: 'restricted' });
  });

  it('names nobody for an unmatched number with no handover', async () => {
    const party = await resolveQuickCallParty({
      lookups: partyLookups({ 'c-1': ada }),
      match: { status: 'unmatched', contactId: null, clientId: null },
    });

    // Nobody to name is not the same as nobody this agent may name: the screen
    // says "we do not recognise this number", not "you have no access".
    expect(party).toEqual({ contact: null, client: null, outcome: 'unidentified' });
  });

  it('names nobody when the matched caller belongs to a client the agent cannot see', async () => {
    const party = await resolveQuickCallParty({
      lookups: partyLookups({ 'c-1': ada }, ['cl-2']),
      match: matchedAda,
    });

    expect(party).toEqual({ contact: null, client: null, outcome: 'restricted' });
  });

  it('keeps a caller whose contact carries no client, and says only the client is missing', async () => {
    // Told "this number belongs to a client you do not have access to" for a
    // caller sitting named on their card is simply untrue — and makes
    // "restricted" useless as a signal. Nothing is hidden here: there is no
    // client on the record to log the call against yet.
    const party = await resolveQuickCallParty({
      lookups: partyLookups({ 'c-3': stranger }),
      match: { status: 'matched', contactId: 'c-3', clientId: null },
    });

    expect(party.outcome).toBe('clientless');
    expect(party.contact?.id).toBe('c-3');
    expect(party.client).toBeNull();
  });

  it('logs a clientless caller against the client the agent then picks', async () => {
    const party = await resolveQuickCallParty({
      lookups: partyLookups({ 'c-3': stranger }),
      match: { status: 'matched', contactId: 'c-3', clientId: null },
      explicitContactId: 'c-3',
      explicitClientId: 'cl-1',
    });

    // The caller is kept through the pick: they were never in doubt.
    expect(party.outcome).toBe('resolved');
    expect(party.contact?.id).toBe('c-3');
    expect(party.client).toEqual(clients['cl-1']);
  });

  it('still refuses a client the agent cannot see for a clientless caller', async () => {
    const party = await resolveQuickCallParty({
      lookups: partyLookups({ 'c-3': stranger }, ['cl-1']),
      match: { status: 'matched', contactId: 'c-3', clientId: null },
      explicitContactId: 'c-3',
      explicitClientId: 'cl-2',
    });

    expect(party).toEqual({ contact: null, client: null, outcome: 'restricted' });
  });

  it('resolves an ambiguous number only once the agent picks one of the candidates', async () => {
    const lookups = partyLookups({ 'c-1': ada, 'c-2': grace });
    const ambiguous = { status: 'ambiguous' as const, contactId: null, clientId: null };

    expect(await resolveQuickCallParty({ lookups, match: ambiguous })).toEqual({
      contact: null,
      client: null,
      outcome: 'unidentified',
    });
    const picked = await resolveQuickCallParty({ lookups, match: ambiguous, explicitContactId: 'c-2' });
    expect(picked.contact?.id).toBe('c-2');
    expect(picked.client).toEqual(clients['cl-2']);
  });
});
