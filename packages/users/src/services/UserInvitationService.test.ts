import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IUser } from '@alga-psa/types';

const fixture = vi.hoisted(() => ({
  insert: vi.fn(),
  update: vi.fn(),
  pending: undefined as Record<string, unknown> | undefined,
  existingUser: undefined as { user_id: string } | undefined,
}));

vi.mock('@alga-psa/db', () => ({
  requireTenantId: async () => 'tenant-1',
  tenantDb: () => ({
    table: (name: string) => {
      const query = {
        where: () => query,
        whereRaw: () => query,
        whereNot: () => query,
        select: () => query,
        forUpdate: () => query,
        first: async () => name === 'users' ? fixture.existingUser : fixture.pending,
        update: (row: Record<string, unknown>) => {
          fixture.update(row);
          return { returning: async () => [] };
        },
        insert: (row: Record<string, unknown>) => ({
          returning: async () => fixture.insert(row),
        }),
      };
      return query;
    },
  }),
}));
vi.mock('@alga-psa/user-composition/actions', () => ({ getCurrentUser: vi.fn() }));
vi.mock('@alga-psa/auth', () => ({
  checkPortalInvitationLimit: async () => ({ success: true }),
  formatRateLimitError: async () => 'rate limited',
}));

import { UserInvitationService } from './UserInvitationService';

const actor = { user_id: 'resender', username: 'pat' } as IUser;
const params = { email: '  New.User@Example.test  ', firstName: 'New', lastName: 'User', roleId: 'role-1' };
const trx = { fn: { now: () => new Date() }, raw: vi.fn(() => 'expiry') } as any;

describe('UserInvitationService persistence', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fixture.pending = undefined;
    fixture.existingUser = undefined;
    fixture.insert.mockImplementation(async (row: Record<string, unknown>) => [{ invitation_id: 'invite-1', token: row.token }]);
  });

  it('writes the normalized identity, matching user snapshot, and tenant validity', async () => {
    fixture.existingUser = { user_id: 'matching-user' };
    await expect(UserInvitationService.createInvitationWithTransaction(params, trx, 7, actor))
      .resolves.toMatchObject({ success: true, invitationId: 'invite-1' });
    expect(fixture.insert).toHaveBeenCalledWith(expect.objectContaining({
      email: 'new.user@example.test', email_normalized: 'new.user@example.test',
      invited_user_id: 'matching-user', tenant: 'tenant-1', expires_at: 'expiry',
      metadata: expect.objectContaining({ role_grant: { granted_by: 'resender', role_id: 'role-1' } }),
    }));
    expect(trx.raw).toHaveBeenCalledWith('now() + make_interval(days => ?)', [7]);
  });

  it('refreshes a pending row and binds the rotated token to the resender and requested role', async () => {
    fixture.pending = {
      invitation_id: 'existing', token: 'old-token', role_id: 'old-role', invited_user_id: 'matching-user',
      metadata: { created_by: 'sender', role_grant: { granted_by: 'sender', role_id: 'old-role' } },
    };
    const result = await UserInvitationService.createInvitationWithTransaction(
      { ...params, pendingInvitationId: 'existing' }, trx, 7, actor,
    );

    expect(result).toMatchObject({ success: true, invitationId: 'existing', token: expect.any(String) });
    expect(result.token).not.toBe('old-token');
    expect(fixture.update).toHaveBeenCalledWith(expect.objectContaining({
      token: result.token, role_id: 'role-1', expires_at: 'expiry',
      metadata: { created_by: 'sender', role_grant: { granted_by: 'resender', role_id: 'role-1' } },
    }));
    expect(fixture.update.mock.calls[0][0]).not.toHaveProperty('invited_user_id');
    expect(fixture.insert).not.toHaveBeenCalled();
  });

  it('leaves provisioned administrator invitations to the provisioning flow', async () => {
    fixture.pending = { invitation_id: 'existing', metadata: { co_managed_initial_admin: true } };
    await expect(UserInvitationService.createInvitationWithTransaction(
      { ...params, pendingInvitationId: 'existing' }, trx, 7, actor,
    )).resolves.toMatchObject({ success: false });
    expect(fixture.update).not.toHaveBeenCalled();
    expect(fixture.insert).not.toHaveBeenCalled();
  });
});
