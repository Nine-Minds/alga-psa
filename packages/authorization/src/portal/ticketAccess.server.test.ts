import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  user: null as any,
  ticket: null as any,
  visibility: null as any,
  visibilityError: false,
  submissionScope: vi.fn(),
  submissionRows: vi.fn(),
  snapshot: vi.fn(),
  locked: vi.fn(),
}));

vi.mock('@alga-psa/db', () => ({
  tenantDb: () => ({ table: (name: string) => ({
    where: (filters: { is_inactive?: boolean }) => {
      const builder = {
        first: async () => name === 'users'
          ? state.user?.is_inactive === true && filters.is_inactive === false ? undefined : state.user
          : state.ticket,
        forShare: () => builder,
        forUpdate: () => { state.locked(); return builder; },
        select: () => ({ forShare: async () => [{ submission_id: 'submission', created_ticket_id: ticketId }] }),
      };
      return builder;
    },
  }) }),
}));
vi.mock('../serviceRequestReadAuthorization', () => ({
  createServiceRequestReadScope: state.submissionScope,
  selectReadableServiceRequests: state.submissionRows,
  projectReadableServiceRequestRows: state.submissionRows,
}));
vi.mock('./visibility.server', () => ({
  getClientContactVisibilityContext: async () => { if (state.visibilityError) throw new Error('boom'); return state.visibility; },
}));
vi.mock('../bundles/service', async original => ({
  ...await original<typeof import('../bundles/service')>(),
  loadAuthorizationEvaluationSnapshot: state.snapshot,
}));

import { canReadTicket, canWriteTicket } from './ticketAccess.server';

const ticketId = '00000000-0000-4000-8000-000000000001';
const conn = { isTransaction: true } as any;
const snapshot = { roleIds: [], teamIds: [], managedUserIds: [], portfolioClientIds: [], rules: [] };
const ticket = { ticket_id: ticketId, client_id: 'cl1', board_id: 'b1', contact_name_id: 'c2', attributes: null };
const scope = { effectiveTicketScope: 'contact', contactId: 'c1', clientId: 'cl1', visibleBoardIds: ['b1'] };

beforeEach(() => {
  state.user = { user_id: 'u1', user_type: 'client', contact_id: 'c1' };
  state.ticket = ticket;
  state.visibility = scope;
  state.visibilityError = false;
  state.snapshot.mockReset().mockResolvedValue(snapshot);
  state.locked.mockClear();
  state.submissionScope.mockReset().mockResolvedValue({ subject: { tenant: 't', userId: 'u1', userType: 'client' } });
  state.submissionRows.mockReset().mockResolvedValue([]);
});

describe('ticketAccess.server', () => {
  it('denies missing users and tickets', async () => {
    state.user = undefined;
    expect(await canReadTicket(conn, 't', 'u1', ticketId)).toBe(false);
    state.user = { user_id: 'u1', user_type: 'internal' }; state.ticket = undefined;
    expect(await canReadTicket(conn, 't', 'u1', ticketId)).toBe(false);
  });
  it('client: contact scope denies a sibling ticket, grants admit it', async () => {
    expect(await canReadTicket(conn, 't', 'u1', ticketId)).toBe(false);
    state.ticket = { ...ticket, contact_name_id: 'c1' };
    expect(await canReadTicket(conn, 't', 'u1', ticketId)).toBe(true);
    state.ticket = { ...ticket, attributes: { watch_list: [{ entity_type: 'contact', entity_id: 'c1', active: true }] } };
    state.visibility = { ...scope, watchGrant: true };
    expect(await canWriteTicket(conn, 't', 'u1', ticketId)).toBe(true);
  });
  it('client: the ticket\'s contact group admits a member to read and write, on an allowed board only', async () => {
    state.ticket = { ...ticket, contact_group_id: 'g1' };
    expect(await canReadTicket(conn, 't', 'u1', ticketId)).toBe(false);
    state.visibility = { ...scope, visibilityGroupIds: ['g1'] };
    expect(await canReadTicket(conn, 't', 'u1', ticketId)).toBe(true);
    expect(await canWriteTicket(conn, 't', 'u1', ticketId)).toBe(true);
    state.visibility = { ...scope, visibilityGroupIds: ['g1'], visibleBoardIds: ['b2'] };
    expect(await canReadTicket(conn, 't', 'u1', ticketId)).toBe(false);
  });
  it('client: client scope, other client, no contact and unresolved context', async () => {
    state.visibility = { ...scope, effectiveTicketScope: 'client' };
    expect(await canReadTicket(conn, 't', 'u1', ticketId)).toBe(true);
    state.ticket = { ...ticket, client_id: 'other' };
    expect(await canReadTicket(conn, 't', 'u1', ticketId)).toBe(false);
    state.ticket = ticket; state.user = { ...state.user, contact_id: null };
    expect(await canReadTicket(conn, 't', 'u1', ticketId)).toBe(false);
    state.user = { ...state.user, contact_id: 'c1' }; state.visibilityError = true;
    expect(await canReadTicket(conn, 't', 'u1', ticketId)).toBe(false);
  });
  it('consults readable linked submissions only for an opted-in client on the ticket client', async () => {
    const options = { allowServiceRequestSubmissionLink: true };
    state.submissionRows.mockResolvedValue([{ created_ticket_id: 'other' }, { created_ticket_id: ticketId }]);
    expect(await canReadTicket(conn, 't', 'u1', ticketId)).toBe(false);
    expect(state.submissionScope).not.toHaveBeenCalled();
    expect(await canReadTicket(conn, 't', 'u1', ticketId, options)).toBe(true);
    expect(await canWriteTicket(conn, 't', 'u1', ticketId, options)).toBe(true);

    state.ticket = { ...ticket, client_id: 'different-client' };
    expect(await canReadTicket(conn, 't', 'u1', ticketId, options)).toBe(false);
    state.ticket = ticket;
    state.user = { ...state.user, is_inactive: true };
    expect(await canWriteTicket(conn, 't', 'u1', ticketId, options)).toBe(false);
    expect(state.submissionScope).toHaveBeenCalledTimes(1);
  });

  it('fails closed when submission authorization is unavailable or withholds the link', async () => {
    const options = { allowServiceRequestSubmissionLink: true };
    state.submissionScope.mockRejectedValueOnce(new Error('lookup failed'));
    state.submissionRows.mockRejectedValueOnce(new Error('link lookup failed'));
    expect(await canReadTicket(conn, 't', 'u1', ticketId, options)).toBe(false);
    expect(await canWriteTicket(conn, 't', 'u1', ticketId, options)).toBe(false);
    expect(state.submissionRows).toHaveBeenCalledTimes(1);

    state.submissionRows.mockResolvedValue([{ submission_id: 'submission' }]);
    expect(await canReadTicket(conn, 't', 'u1', ticketId, options)).toBe(false);
  });

  it('uses a locked snapshot for writes and an unlocked snapshot for reads', async () => {
    state.user = { user_id: 'u1', user_type: 'internal' };
    expect(await canReadTicket(conn, 't', 'u1', ticketId)).toBe(true);
    expect(await canWriteTicket(conn, 't', 'u1', ticketId)).toBe(true);
    expect(state.snapshot.mock.calls.map(([, , options]) => options)).toEqual([{ lock: false }, { lock: true }]);
    expect(state.locked).toHaveBeenCalledOnce();
    expect(state.locked.mock.invocationCallOrder[0]).toBeLessThan(state.snapshot.mock.invocationCallOrder[1]);
  });

  it('fails closed when the policy snapshot cannot be loaded', async () => {
    state.user = { user_id: 'u1', user_type: 'internal' };
    state.snapshot.mockRejectedValue(new Error('bundle lookup failed'));
    expect(await canReadTicket(conn, 't', 'u1', ticketId)).toBe(false);
    expect(await canWriteTicket(conn, 't', 'u1', ticketId)).toBe(false);
  });

  it.each(['read', 'update'])('requires an in-scope %s decision to write', async action => {
    state.user = { user_id: 'u1', user_type: 'internal' };
    state.snapshot.mockResolvedValue({
      ...snapshot,
      rules: [{
        rule_id: 'selected-client-rule', resource_type: 'ticket', action,
        template_key: 'selected_clients', config: { selectedClientIds: ['allowed-client'] },
      }],
    });
    expect(await canReadTicket(conn, 't', 'u1', ticketId)).toBe(action === 'update');
    expect(await canWriteTicket(conn, 't', 'u1', ticketId)).toBe(false);
    state.ticket = { ...ticket, client_id: 'allowed-client' };
    expect(await canWriteTicket(conn, 't', 'u1', ticketId)).toBe(true);
  });

  it('denies other user types', async () => {
    state.user = { user_id: 'u1', user_type: 'service' };
    expect(await canReadTicket(conn, 't', 'u1', ticketId)).toBe(false);
  });
});
