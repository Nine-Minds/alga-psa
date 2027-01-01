import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { authorizeTicketRecordMutation } from '../lib/ticketRecordAuthorization';

// The wiring of updateTicket to the record-level check. The policy decision itself is covered on a real database
// by server/src/test/integration/authorization/updateTicketRecordAuthz.integration.test.ts.
const state = vi.hoisted(() => ({
  ticket: {} as Record<string, unknown>,
  /** Every step in order: the row lock, the check, and each write. */
  steps: [] as string[],
}));
const authorize = vi.hoisted(() => vi.fn());
const loadSnapshot = vi.hoisted(() => vi.fn());
const writeActivity = vi.hoisted(() => vi.fn(async () => { state.steps.push('audit'); }));
const publish = vi.hoisted(() => vi.fn(async () => undefined));
const ticketId = '10000000-0000-4000-8000-000000000001';

function trx(table: string): any {
  const query: any = {
    where: () => query,
    forUpdate: () => { state.steps.push(`lock ${table}`); return query; },
    forShare: () => query,
    first: async () => {
      if (table === 'tickets') return state.ticket;
      if (table === 'users') return { user_id: 'editor', user_type: 'internal', tenant: 'tenant-1' };
      return { status_id: 'status-1', is_closed: false };
    },
    update: (data: Record<string, unknown>) => {
      state.steps.push(`update ${table}`);
      return { returning: async () => [{ ...state.ticket, ...data }] };
    },
  };
  return query;
}
trx.fn = { now: () => new Date().toISOString() };
trx.raw = (value: string) => value;
trx.isTransaction = true;

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: any) => async (...args: any[]) =>
    action({ user_id: 'editor', user_type: 'internal', tenant: 'tenant-1', roles: [] }, { tenant: 'tenant-1' }, ...args),
  withOptionalAuth: (action: any) => action,
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: vi.fn(async () => true) }));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }),
  withTransaction: async (_db: unknown, callback: (conn: unknown) => unknown) => callback(trx),
  registerAfterCommit: vi.fn(),
  recordTicketAssigneeChange: vi.fn(),
  releaseSeatTicketOnMove: vi.fn(async () => ({ assigneeCleared: false })),
  tenantDb: (conn: any) => ({ table: (table: string) => conn(table) }),
}));
vi.mock('../lib/ticketRecordAuthorization', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/ticketRecordAuthorization')>();
  return {
    ...actual,
    authorizeTicketRecordMutation: authorize,
  };
});
vi.mock('@alga-psa/authorization/bundles/service', () => ({
  authorizationEvaluationSnapshotQuery: vi.fn(),
  loadAuthorizationEvaluationSnapshot: loadSnapshot,
  bundleNarrowingRuleFromRow: vi.fn(),
  resolveBundleNarrowingRulesForEvaluation: vi.fn(async () => []),
}));
vi.mock('@alga-psa/shared/lib/ticketActivity', async (importOriginal) => ({
  ...await importOriginal<typeof import('@alga-psa/shared/lib/ticketActivity')>(),
  recordTicketUpdateActivity: writeActivity,
}));
vi.mock('@alga-psa/shared/lib/tickets/ticketLifecycleEvents', () => ({
  publishTicketTransitionsAfterCommit: vi.fn(async () => []),
}));
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: publish, publishWorkflowEvent: publish, publishStoredWorkflowEvent: publish,
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

import { updateTicket } from './ticketActions';

describe('updateTicket record-level authorization', () => {
  let actualAuthorize: typeof authorizeTicketRecordMutation;

  beforeEach(async () => {
    vi.clearAllMocks();
    state.steps = [];
    state.ticket = {
      ticket_id: ticketId, title: 'Before', client_id: 'client-1', board_id: 'board-1', status_id: 'status-1',
      entered_by: 'creator', assigned_to: null, assigned_team_id: null, billing_profile_id: 'profile-1', attributes: {},
    };
    actualAuthorize = (await vi.importActual<typeof import('../lib/ticketRecordAuthorization')>(
      '../lib/ticketRecordAuthorization',
    )).authorizeTicketRecordMutation;
    authorize.mockImplementation(async () => { state.steps.push('authorize'); return state.ticket; });
  });

  it('U1: hands the normalised proposal to the transaction authorization gate before any write', async () => {
    expect(await updateTicket(ticketId, { title: 'After', billing_profile_id: undefined } as any)).toBe('success');

    expect(authorize).toHaveBeenCalledTimes(1);
    const [input] = authorize.mock.calls[0];
    expect(input).toMatchObject({
      trx, tenant: 'tenant-1', ticketId, action: 'update', principal: { user: { user_id: 'editor' } },
      proposed: { title: 'After', billing_profile_id: null },
      requireUpdatePermission: true,
    });
    expect(state.steps).toEqual(['authorize', 'update tickets', 'audit']);
  });

  it('U2: a refusal returns permissionError with no update, audit entry or event', async () => {
    authorize.mockRejectedValue(new Error('Permission denied: Cannot access ticket'));

    expect(await updateTicket(ticketId, { title: 'After' } as any))
      .toEqual({ permissionError: 'Permission denied: Cannot access ticket' });
    expect(state.steps).toEqual([]);
    expect(writeActivity).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it('U4: a policy lookup failure rejects the save and writes nothing', async () => {
    authorize.mockImplementation(actualAuthorize);
    loadSnapshot.mockRejectedValue(new Error('policy lookup failed'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(updateTicket(ticketId, { title: 'After' } as any)).rejects.toThrow('policy lookup failed');
    expect(loadSnapshot).toHaveBeenCalledTimes(1);
    expect(state.steps).toEqual(['lock tickets']);
    expect(writeActivity).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    log.mockRestore();
  });
});
