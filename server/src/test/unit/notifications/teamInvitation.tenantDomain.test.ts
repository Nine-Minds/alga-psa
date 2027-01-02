import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  tenant: 'tenant-a',
  domains: [] as Array<{ tenant: string; domain: string; surface: string; status: string }>,
  send: vi.fn(),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: (...args: any[]) => unknown) => (params: unknown) =>
    action({ user_id: 'actor-id', user_type: 'internal', first_name: 'Pat', last_name: 'Admin' }, { tenant: state.tenant }, params),
}));
vi.mock('@alga-psa/authorization/roleGrantAuthorization', () => ({
  assertMspRoleGrantsWithinActorPermissions: async () => undefined,
}));
vi.mock('@alga-psa/user-composition/lib/permissions', () => ({ hasPermission: async () => true }));
vi.mock('@alga-psa/email', () => ({
  TenantEmailService: { getInstance: () => ({ isConfigured: async () => true }) },
  sendTeamInvitationEmail: state.send,
}));
vi.mock('@alga-psa/licensing', () => ({ findPendingInvitation: async () => null }));
vi.mock('../../../../../packages/users/src/lib/internalUserLicenseGuard', () => ({
  lockInternalUserSeats: async () => undefined,
  countPendingInvitationSeats: async () => 0,
  checkInternalUserLicenseLimit: async () => ({ coManaged: false }),
  isInternalUserLicenseLimitRejected: () => false,
}));
vi.mock('../../../../../packages/users/src/lib/coManagedInvitationCapability', () => ({}));
vi.mock('../../../../../packages/users/src/services/UserInvitationService', () => ({
  UserInvitationService: {
    createInvitationWithTransaction: async () => ({
      success: true, invitationId: 'test-invite', token: 'invite+/=?&',
    }),
  },
}));
vi.mock('@alga-psa/db', () => {
  const knex = { fn: { now: () => 'now' }, transaction: async (run: (trx: unknown) => unknown) => run(knex) };
  return {
    createTenantKnex: async () => ({ knex, tenant: state.tenant }),
    tenantDb: (_conn: unknown, tenant: string) => ({
      table: (name: string) => {
        const query = {
          where: () => query, whereNull: () => query, whereRaw: () => query,
          first: async () => name === 'roles' ? { role_id: 'test-role', role_name: 'Technician' } : undefined,
          select: () => name === 'portal_domains'
            ? Promise.resolve(state.domains.filter((row) => row.tenant === tenant))
            : query,
        };
        return query;
      },
      tenantJoin: () => undefined,
    }),
  };
});

import { sendUserInvitation } from '../../../../../packages/users/src/actions/user-actions/userInvitationActions';

describe('team invitation link in outbound mail', () => {
  beforeEach(() => {
    state.send.mockClear();
    state.tenant = 'tenant-a';
    vi.stubEnv('NEXT_PUBLIC_BASE_URL', 'https://invite-canonical.example.test');
    vi.stubEnv('NEXTAUTH_URL', 'https://other-config.example.test');
  });

  afterEach(() => vi.unstubAllEnvs());

  it.each([
    ['both', 'active', true],
    ['msp', 'active', true],
    ['client_portal', 'active', false],
    ['msp', 'disabled', false],
    [null, 'active', false],
  ])('uses the MSP origin for a %s %s domain when eligible', async (surface, status, custom) => {
    state.domains = [
      { tenant: 'tenant-b', domain: 'other-tenant.example.test', surface: 'both', status: 'active' },
      ...(surface ? [{ tenant: state.tenant, domain: 'help.example.test', surface, status }] : []),
    ];

    const result = await sendUserInvitation({
      email: 'Tech@Example.test', firstName: 'A', lastName: 'Tech', roleId: 'test-role',
    });

    expect(result).toMatchObject({ success: true, invitationId: 'test-invite' });
    expect(state.send).toHaveBeenCalledOnce();
    expect(state.send).toHaveBeenCalledWith(expect.objectContaining({
      tenant: state.tenant, email: 'tech@example.test',
    }));
    const url = new URL(state.send.mock.calls[0][0].inviteLink);
    expect(url.origin).toBe(custom ? 'https://help.example.test' : 'https://invite-canonical.example.test');
    expect(url.pathname).toBe('/auth/team/setup');
    expect([...url.searchParams]).toEqual([['token', 'invite+/=?&']]);
  });
});
