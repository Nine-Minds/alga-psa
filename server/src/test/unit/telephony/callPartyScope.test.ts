/**
 * Who a technician may say is on the phone (#alga-2026-0003510).
 *
 * This is the write side of the card's read scope, and the only place it can
 * be checked at all: ingestion files the journaled call — and its interaction —
 * on the claim's party with no acting user left to ask. The record reads
 * themselves (and their narrowing) are tested in packages/telephony; what is
 * asserted here is that a party is resolved rather than trusted.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const TENANT = 'tenant-1';

const state = vi.hoisted(() => ({
  /** Clients this agent may read, or null for "not narrowed by client". */
  readableClientIds: null as string[] | null,
  /** Contacts in the tenant, with the client each belongs to. */
  contacts: {} as Record<string, string | null>,
  clients: [] as string[],
  scopeCalls: 0,
}));

vi.mock('@alga-psa/authorization', () => ({
  resolveReadableScope: vi.fn(async () => {
    state.scopeCalls += 1;
    return {
      clientIdsByResource: {
        contact: state.readableClientIds,
        client: state.readableClientIds,
        ticket: state.readableClientIds,
        interaction: state.readableClientIds,
      },
      boardIds: null,
    };
  }),
}));

vi.mock('@alga-psa/authorization/kernel', () => ({ RequestLocalAuthorizationCache: class {} }));

vi.mock('@alga-psa/telephony', () => ({ matchCallParty: vi.fn() }));

vi.mock('@alga-psa/telephony/services/incomingCallPayload', () => ({
  // The real lookups over the real tables, in miniature: a record outside the
  // readable clients is not found at all, which is the rule under test.
  createIncomingCallLookups: (params: any) => {
    const visible = (clientId: string | null) =>
      params.readableClientIds === null || clientId === null || params.readableClientIds.includes(clientId);
    return {
      loadContact: async (contactId: string) => {
        if (!(contactId in state.contacts)) return null;
        const clientId = state.contacts[contactId];
        return visible(clientId) ? { id: contactId, name: contactId, email: null, phone: null, clientId } : null;
      },
      loadClient: async (clientId: string) =>
        state.clients.includes(clientId) && visible(clientId) ? { id: clientId, name: clientId } : null,
    };
  },
}));

import { authorizeCallParty } from '@/lib/telephony/callPartyScope';

const user = { user_id: 'user-1', user_type: 'internal' };

beforeEach(() => {
  state.readableClientIds = null;
  state.contacts = { 'contact-mine': 'client-mine', 'contact-theirs': 'client-theirs' };
  state.clients = ['client-mine', 'client-theirs'];
  state.scopeCalls = 0;
});

describe('authorizeCallParty', () => {
  it('passes a party the technician may read', async () => {
    await expect(authorizeCallParty({ knex: {}, tenant: TENANT, user, contactId: 'contact-mine' }))
      .resolves.toEqual({ contactId: 'contact-mine', clientId: 'client-mine' });
  });

  it('refuses a contact outside the technician’s clients', async () => {
    state.readableClientIds = ['client-mine'];

    await expect(authorizeCallParty({ knex: {}, tenant: TENANT, user, contactId: 'contact-theirs' }))
      .resolves.toBeNull();
  });

  it('refuses a client outside them, with no contact to hide behind', async () => {
    state.readableClientIds = ['client-mine'];

    await expect(authorizeCallParty({ knex: {}, tenant: TENANT, user, clientId: 'client-theirs' }))
      .resolves.toBeNull();
  });

  it('refuses a contact that does not exist', async () => {
    await expect(authorizeCallParty({ knex: {}, tenant: TENANT, user, contactId: 'contact-nowhere' }))
      .resolves.toBeNull();
  });

  it('takes the contact’s own client, not the one sent alongside it', async () => {
    // A mixed pair would file the call under a client that has nothing to do
    // with the person on the phone.
    await expect(
      authorizeCallParty({
        knex: {},
        tenant: TENANT,
        user,
        contactId: 'contact-mine',
        clientId: 'client-theirs',
      }),
    ).resolves.toEqual({ contactId: 'contact-mine', clientId: 'client-mine' });
  });

  it('lets a call with no known party through without asking anything', async () => {
    // An unknown caller is ordinary; there is nothing to authorize.
    await expect(authorizeCallParty({ knex: {}, tenant: TENANT, user }))
      .resolves.toEqual({ contactId: null, clientId: null });
    expect(state.scopeCalls).toBe(0);
  });
});
