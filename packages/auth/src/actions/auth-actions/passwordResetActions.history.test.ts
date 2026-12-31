import { beforeEach, describe, expect, it, vi } from 'vitest';

// getPasswordResetHistory is callable by action ID from any signed-in browser,
// so the permission check inside it is the only thing between a client portal
// user and another user's reset history.
const { actor, createTenantKnex, getCurrentUser, hasPermissionMock, getResetHistoryMock } = vi.hoisted(() => ({
  actor: { user_id: 'actor-1', tenant: 'tenant-1', user_type: 'internal' },
  createTenantKnex: vi.fn(),
  getCurrentUser: vi.fn(),
  hasPermissionMock: vi.fn(),
  getResetHistoryMock: vi.fn(),
}));

vi.mock('../../lib/getCurrentUser', () => ({ getCurrentUserWithRevocationCheck: getCurrentUser }));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex,
  runWithTenant: (_tenant: string, run: () => unknown) => run(),
}));
vi.mock('@alga-psa/licensing/billing-catalog-scope', () => ({
  runWithBillingCatalogRequest: (run: () => unknown) => run(),
}));
vi.mock('../../lib/rbac', () => ({ hasPermission: hasPermissionMock }));
vi.mock('@alga-psa/auth', () => ({ PasswordResetService: { getResetHistory: getResetHistoryMock } }));
vi.mock('../useRegister', () => ({ recoverPassword: vi.fn() }));
vi.mock('../../lib/passwordReset', () => ({ redeemResetToken: vi.fn() }));

import { AuthenticationError } from '../../lib/withAuth';
import { getPasswordResetHistory } from './passwordResetActions';

const CREATED = new Date('2020-01-01T00:00:00Z');
const PAST = new Date('2020-01-01T01:00:00Z');
const FUTURE = new Date('2999-01-01T00:00:00Z');

function tokenRow(overrides: Record<string, unknown>) {
  return {
    token_id: 'token-1',
    tenant: 'tenant-1',
    user_id: 'target-1',
    token_hash: 'secret-hash',
    email: 'target@example.test',
    user_type: 'internal',
    created_at: CREATED,
    expires_at: FUTURE,
    used_at: null,
    metadata: { password_fingerprint: 'secret' },
    ...overrides,
  };
}

const knex = {};

beforeEach(() => {
  createTenantKnex.mockReset().mockResolvedValue({ knex });
  getCurrentUser.mockReset().mockResolvedValue(actor);
  hasPermissionMock.mockReset().mockResolvedValue(true);
  getResetHistoryMock.mockReset().mockResolvedValue([]);
});

describe('getPasswordResetHistory', () => {
  it('rejects unauthenticated callers before opening a connection or reading history', async () => {
    getCurrentUser.mockResolvedValue(null);

    await expect(getPasswordResetHistory('target-1')).rejects.toBeInstanceOf(AuthenticationError);
    expect(createTenantKnex).not.toHaveBeenCalled();
    expect(hasPermissionMock).not.toHaveBeenCalled();
    expect(getResetHistoryMock).not.toHaveBeenCalled();
  });

  it('refuses a caller without security_settings:read before reading anything', async () => {
    hasPermissionMock.mockResolvedValue(false);

    const result = await getPasswordResetHistory('target-1');

    expect(result).toEqual({
      permissionError: 'Permission denied: You do not have permission to view password reset history.',
    });
    expect(createTenantKnex).toHaveBeenCalledExactlyOnceWith(actor.tenant);
    expect(hasPermissionMock).toHaveBeenCalledExactlyOnceWith(actor, 'security_settings', 'read', knex);
    expect(getResetHistoryMock).not.toHaveBeenCalled();
  });

  it('makes no exception for the caller\'s own history', async () => {
    hasPermissionMock.mockResolvedValue(false);

    expect(await getPasswordResetHistory(actor.user_id)).toHaveProperty('permissionError');
    expect(getResetHistoryMock).not.toHaveBeenCalled();
  });

  it('reads in the caller\'s tenant and returns only the audit fields with a status', async () => {
    getResetHistoryMock.mockResolvedValue([
      tokenRow({ token_id: 'used', expires_at: PAST, used_at: CREATED }),
      tokenRow({ token_id: 'expired', expires_at: PAST }),
      tokenRow({ token_id: 'pending' }),
    ]);

    const result = await getPasswordResetHistory('target-1');

    expect(getResetHistoryMock).toHaveBeenCalledExactlyOnceWith('target-1', actor.tenant);
    expect(hasPermissionMock).toHaveBeenCalledBefore(getResetHistoryMock);
    const common = { email: 'target@example.test', created_at: CREATED };
    expect(result).toEqual([
      { ...common, token_id: 'used', expires_at: PAST, used_at: CREATED, status: 'used' },
      { ...common, token_id: 'expired', expires_at: PAST, used_at: null, status: 'expired' },
      { ...common, token_id: 'pending', expires_at: FUTURE, used_at: null, status: 'pending' },
    ]);
  });

  it('is empty when the service fails', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    getResetHistoryMock.mockRejectedValue(new Error('boom'));

    expect(await getPasswordResetHistory('target-1')).toEqual([]);
    consoleError.mockRestore();
  });
});
