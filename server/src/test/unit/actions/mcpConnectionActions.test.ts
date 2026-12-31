import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  enterprise: true,
  getUserRoles: vi.fn(),
  listTenantConnections: vi.fn(),
  adminRevokeGrant: vi.fn(),
}));

// The raw action, so that each case brings its own user and context.
vi.mock('@alga-psa/auth/withAuth', () => ({ withAuth: (action: any) => action }));
vi.mock('@alga-psa/auth/actions', () => ({ getUserRoles: mocks.getUserRoles }));
vi.mock('@/lib/features', () => ({ isEnterpriseEdition: () => mocks.enterprise }));
vi.mock('@product/mcp/entry', () => ({
  listTenantConnections: mocks.listTenantConnections,
  adminRevokeGrant: mocks.adminRevokeGrant,
}));

import { isActionMessageError, isActionPermissionError } from '@alga-psa/ui/lib/errorHandling';
import * as actions from '@/lib/actions/mcpConnectionActions';

type RawAction = (user: any, ctx: any, ...args: any[]) => Promise<any>;
const list = actions.adminListMcpConnections as unknown as RawAction;
const disconnect = actions.adminDisconnectMcpConnection as unknown as RawAction;

const ctx = { tenant: 'tenant-1' };
const grantId = '7d1f3f0e-5b1c-4f0e-9a43-0f6a3c1b2d4e';
const user = (user_type: string) => ({ user_id: 'user-1', user_type, tenant: 'tenant-1' });

describe('admin MCP connection actions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.enterprise = true;
    mocks.getUserRoles.mockResolvedValue([{ role_name: 'admin' }]);
    mocks.listTenantConnections.mockResolvedValue([{ grantId }]);
    mocks.adminRevokeGrant.mockResolvedValue(true);
  });

  const expectRefused = async (user_type: string) => {
    expect(isActionPermissionError(await list(user(user_type), ctx))).toBe(true);
    expect(isActionPermissionError(await disconnect(user(user_type), ctx, grantId))).toBe(true);
    expect(mocks.listTenantConnections).not.toHaveBeenCalled();
    expect(mocks.adminRevokeGrant).not.toHaveBeenCalled();
  };

  it.each(['client', 'service'])('refuses a %s user before looking at roles', async (user_type) => {
    await expectRefused(user_type);
    expect(mocks.getUserRoles).not.toHaveBeenCalled();
  });

  it('refuses an internal user without the Admin role', async () => {
    mocks.getUserRoles.mockResolvedValue([{ role_name: 'Technician' }]);
    await expectRefused('internal');
  });

  it('works in the tenant of the session, as the signed-in admin', async () => {
    await expect(list(user('internal'), ctx)).resolves.toEqual([{ grantId }]);
    expect(mocks.listTenantConnections).toHaveBeenCalledWith('tenant-1');
    await expect(disconnect(user('internal'), ctx, grantId)).resolves.toEqual({ disconnected: true });
    expect(mocks.adminRevokeGrant).toHaveBeenCalledWith({ tenant: 'tenant-1', grantId, actorUserId: 'user-1' });
  });

  it('says not found when nothing was revoked, and does not look up a malformed id', async () => {
    mocks.adminRevokeGrant.mockResolvedValue(false);
    expect(isActionMessageError(await disconnect(user('internal'), ctx, grantId))).toBe(true);
    expect(mocks.adminRevokeGrant).toHaveBeenCalledTimes(1);
    expect(isActionMessageError(await disconnect(user('internal'), ctx, 'nope'))).toBe(true);
    expect(mocks.adminRevokeGrant).toHaveBeenCalledTimes(1);
  });

  it('has nothing to show or revoke in Community Edition', async () => {
    mocks.enterprise = false;
    await expect(list(user('internal'), ctx)).resolves.toEqual([]);
    expect(isActionMessageError(await disconnect(user('internal'), ctx, grantId))).toBe(true);
    expect(mocks.listTenantConnections).not.toHaveBeenCalled();
    expect(mocks.adminRevokeGrant).not.toHaveBeenCalled();
  });
});
