/**
 * Behavioral regression tests for `assertTimeEntryWorkItemAccess`:
 *  - On an unbundled tenant with no built-in resolver subjects, MSP principals (`internal` / `service`)
 *    take the fast path and return the loaded work-item row without invoking row-level policy checks.
 *  - Non-MSP or unspecified `user_type` principals (fail-closed) and bundled tenants still evaluate
 *    `authorizeTicketRecordAccess`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  probeTenantAuthorizationScope: vi.fn(),
  authorizeTicketRecordAccess: vi.fn(),
  hasPermission: vi.fn(),
  ticketRow: {
    ticket_id: 'ticket-1',
    assigned_to: null,
    entered_by: null,
    client_id: 'client-1',
    board_id: null,
    assigned_team_id: null,
    contact_name_id: null,
    billing_profile_id: null,
    attributes: null,
  },
}));

vi.mock('@alga-psa/authorization/subject/tenantScope', () => ({
  probeTenantAuthorizationScope: (...args: unknown[]) => mocks.probeTenantAuthorizationScope(...args),
}));

vi.mock('@alga-psa/authorization/ticketRecordAuthorization', () => ({
  authorizeTicketRecordAccess: (...args: unknown[]) => mocks.authorizeTicketRecordAccess(...args),
}));

vi.mock('@alga-psa/authorization/rbac', () => ({
  hasPermission: (...args: unknown[]) => mocks.hasPermission(...args),
}));

vi.mock('@alga-psa/db', () => ({
  tenantDb: () => ({
    table: () => ({
      where: () => ({
        first: async () => mocks.ticketRow,
      }),
    }),
  }),
}));

import { assertTimeEntryWorkItemAccess } from '../timeEntryAuthorization';

type AccessConn = Parameters<typeof assertTimeEntryWorkItemAccess>[0];
type AccessUser = Parameters<typeof assertTimeEntryWorkItemAccess>[1]['user'];

const dummyConn = {} as unknown as AccessConn;

describe('assertTimeEntryWorkItemAccess', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.probeTenantAuthorizationScope.mockResolvedValue({
      publishedAssignments: false,
      portfolios: false,
      resolverSubjects: false,
    });
    mocks.authorizeTicketRecordAccess.mockResolvedValue(mocks.ticketRow);
    mocks.hasPermission.mockResolvedValue(true);
  });

  it('skips row policy check for an internal MSP user when tenant has no bundles or resolvers', async () => {
    const result = await assertTimeEntryWorkItemAccess(dummyConn, {
      tenant: 'tenant-1',
      user: { user_id: 'u-1', user_type: 'internal', tenant: 'tenant-1' } as unknown as AccessUser,
      workItemType: 'ticket',
      workItemId: 'ticket-1',
    });

    expect(result.ticketRow).toEqual(mocks.ticketRow);
    expect(mocks.authorizeTicketRecordAccess).not.toHaveBeenCalled();
  });

  it.each([
    ['missing user_type', undefined],
    ['client portal user_type', 'client'],
  ])('fails closed via authorizeTicketRecordAccess when actor has %s even without bundles', async (_label, userType) => {
    mocks.authorizeTicketRecordAccess.mockRejectedValueOnce(new Error('Permission denied: Cannot access ticket'));

    await expect(
      assertTimeEntryWorkItemAccess(dummyConn, {
        tenant: 'tenant-1',
        user: {
          user_id: 'u-1',
          ...(userType ? { user_type: userType } : {}),
          tenant: 'tenant-1',
        } as unknown as AccessUser,
        workItemType: 'ticket',
        workItemId: 'ticket-1',
      }),
    ).rejects.toThrow('Ticket not found');

    expect(mocks.authorizeTicketRecordAccess).toHaveBeenCalledTimes(1);
  });

  it('evaluates authorizeTicketRecordAccess for an internal user when bundles are published', async () => {
    mocks.probeTenantAuthorizationScope.mockResolvedValueOnce({
      publishedAssignments: true,
      portfolios: false,
      resolverSubjects: false,
    });
    mocks.authorizeTicketRecordAccess.mockRejectedValueOnce(new Error('Permission denied: Cannot access ticket'));

    await expect(
      assertTimeEntryWorkItemAccess(dummyConn, {
        tenant: 'tenant-1',
        user: { user_id: 'u-1', user_type: 'internal', tenant: 'tenant-1' } as unknown as AccessUser,
        workItemType: 'ticket',
        workItemId: 'ticket-1',
      }),
    ).rejects.toThrow('Ticket not found');

    expect(mocks.authorizeTicketRecordAccess).toHaveBeenCalledWith(
      expect.objectContaining({
        tenant: 'tenant-1',
        ticketId: 'ticket-1',
        action: 'read',
        ticketRow: mocks.ticketRow,
      }),
    );
  });

  it('requires ticket:read even on the fast path, without saying whether the ticket exists', async () => {
    mocks.hasPermission.mockResolvedValueOnce(false);

    await expect(
      assertTimeEntryWorkItemAccess(dummyConn, {
        tenant: 'tenant-1',
        user: { user_id: 'u-1', user_type: 'internal', tenant: 'tenant-1' } as unknown as AccessUser,
        workItemType: 'ticket',
        workItemId: 'ticket-1',
      }),
    ).rejects.toThrow('Permission denied: Cannot access ticket');

    expect(mocks.hasPermission).toHaveBeenCalledWith(expect.anything(), 'ticket', 'read', dummyConn);
  });
});
